import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { future_iso, type Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { operation_request_from_row } from "../src/operation_payloads.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker } from "../src/worker.js";
import { fixture_executable, service_fixture } from "./service_fixture.js";

function pi() {
  const { root, config } = service_fixture({ execution_mode: "client" });
  const project = join(root, "Project");
  mkdirSync(project);
  config.pi_binary_path = fixture_executable(root, "pi_rpc");
  config.bind_projects({ own: project });
  const connection = (execution_mode: string) => {
    const service = new ToolService(new ServerConfig({ ...config, execution_mode }));
    onTestFinished(() => service.close());
    return service;
  };
  const client = connection("client");
  const worker = new CentralWorker(connection("worker"));
  const submit = (message: string, options: Payload = {}) => client.operations.codex_submit_task({
    operation_type: "start_chat", runner: "pi_rpc", project_id: "own", message, ...options,
  });
  const status = (operation_id: string, fields: Payload = {}) => client.operations.codex_get_operation_status({ operation_id, ...fields });
  async function run(message: string, options: Payload = {}, host = worker) {
    const { operationId } = submit(message, options);
    host.schedule_startable_operations();
    const task = host.service.operation_tasks.get(operationId);
    expect(task, JSON.stringify(status(operationId).queueState)).toBeDefined();
    await task!.promise;
    return status(operationId);
  }
  const touch = (name: string) => writeFileSync(join(root, name), "");
  const wait = (name: string) => vi.waitFor(() => expect(existsSync(join(root, name))).toBe(true), { timeout: 4000 });
  const commands = (): Payload[] => readFileSync(join(root, "commands"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  return { root, project, connection, client, worker, storage: client.storage, submit, status, run, wait, touch, commands };
}

it("keeps Pi leases through agent_end, resumes the same session across worker restarts and refuses lost state", async () => {
  const { worker, client, storage, submit, run, status, connection, root, wait, touch, commands } = pi();
  const selection = { provider: "fixture", model_id: "chosen", thinking_level: "high" };
  const options = { ...selection, timeout_seconds: 10800, resource_keys: ["sample.cjs"], client_request_id: "pi-1" };
  const first = submit("first", options);
  const { operationId, chatId } = first;
  expect(first).toMatchObject({ runner: "pi_rpc", status: "queued", idempotent: false, maxAttempts: 1 });
  expect(submit("first", options)).toMatchObject({ idempotent: true, operationId });
  expect(() => submit("first", { ...options, thinking_level: "low" })).toThrow(/different Pi selection/);
  expect(() => submit("first", { client_request_id: "pi-1", runner: "codex_app_server" })).toThrow(/different runner/);
  expect(existsSync(join(root, "launches"))).toBe(false);
  const rpc = vi.spyOn(worker.service.pi_runner!, "run");
  worker.schedule_startable_operations();
  const dispatched = worker.service.operation_tasks.get(operationId)!.promise;
  await wait("agent-ended");
  expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ ...selection, timeout: 10800 }));
  expect(status(operationId)).toMatchObject({
    status: "running", nextRecommendedAction: "poll_operation_status", turnId: chatId,
    runnerState: { promptAcceptedAt: expect.any(String), prePromptSelection: { provider: "fixture", modelId: "chosen", thinkingLevel: "high" } },
    progressEvents: [{ text: "fixture progress" }],
  });
  expect(status(operationId)).not.toHaveProperty("sessionResult");
  expect(status(operationId).turnStatus).not.toHaveProperty("terminalEvidence");
  expect(new Set(storage.list_resource_locks({ operation_id: operationId }).map(row => row.lock_key)))
    .toEqual(new Set(["thread:" + chatId + ":active-turn", "pi-project:own:write"]));
  expect(() => submit("too soon", { operation_type: "send_message", chat_id: chatId })).toThrow(/active/);
  touch("finish-first");
  await dispatched;
  const settled = await client.call("codex_get_operation_status", { operation_id: operationId });
  expect(settled).toMatchObject({
    status: "completed", chatId, turnStatus: { terminalEvidence: { trusted: true, source: "pi_rpc.agent_settled" } },
    sessionResult: { produced: true, source: "assistant" }, finalReport: { text: expect.stringMatching(/:first$/) },
  });
  expect(storage.list_resource_locks({ operation_id: operationId })).toEqual([]);
  const next = { operation_type: "send_message", chat_id: chatId };
  const second = await run("second", next);
  expect(second.turnId).not.toEqual(settled.turnId);
  expect(second.finalReport.text).toBe(settled.finalReport.text + "|second");
  expect(worker.service.app_server).toBeNull();
  await worker.service.close();
  const restarted = new CentralWorker(connection("worker"));
  const third = await run("third", next, restarted);
  expect(third.finalReport.text).toMatch(/:first\|second\|third$/);
  expect(third.runnerState.prePromptSelection).toEqual(settled.runnerState.prePromptSelection);
  expect(readFileSync(join(root, "launches"), "utf8").trimEnd().split("\n")).toHaveLength(2);
  unlinkSync(restarted.service.pi_runner!.session_file(operationId));
  const lost = await run("fourth", next, restarted);
  expect(lost).toMatchObject({ status: "failed", lastError: expect.stringContaining("session is missing") });
  expect(commands().filter(row => row.type === "prompt").map(row => row.message)).toEqual(["first", "second", "third"]);
});

it("does not replay after loss of ownership and accepts the original Pi settlement exactly once", async () => {
  const { worker, storage, submit, status, wait, touch, connection, commands } = pi();
  const id = submit("first", { client_request_id: "lost-owner" }).operationId;
  worker.schedule_startable_operations();
  const dispatched = worker.service.operation_tasks.get(id)!.promise;
  await wait("agent-ended");
  const seen = status(id).executionObservation;
  expect(seen).toMatchObject({ state: "current", lastObservedAt: expect.any(String) });
  storage.update_operation(id, { lease_expires_at: future_iso(-10) });
  const peer = new CentralWorker(connection("worker"));
  peer.schedule_startable_operations();
  peer.cleanup_terminal_locks();
  expect(submit("first", { client_request_id: "lost-owner" })).toMatchObject({
    operationId: id, idempotent: true, phase: "recovery_pending", slotState: { claimed: true },
    executionObservation: { reason: "worker_lease_expired", currentStatus: null, lastObservedAt: seen.lastObservedAt },
  });
  expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(2);
  touch("finish-first");
  await dispatched;
  const settled = status(id);
  expect(settled).toMatchObject({ status: "completed", slotState: { claimed: false },
    reconciliationState: { trustedTerminal: true }, finalReport: { text: expect.stringMatching(/:first$/) } });
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  peer.schedule_startable_operations();
  expect(status(id).completedAt).toBe(settled.completedAt);
  expect(commands().filter(command => command.type === "prompt")).toHaveLength(1);
});

it.skipIf(process.platform === "win32")("observes Pi SIGKILL before an inherited pipe closes, not an ordinary tool exit", async () => {
  const { worker, run, submit, status, storage, commands } = pi();
  expect(await run("short tool")).toMatchObject({
    status: "completed", reconciliationState: { trustedTerminal: true }, executionObservation: { state: "terminal" },
  });
  const id = submit("kill with inherited pipe", { timeout_seconds: 43200 }).operationId;
  worker.schedule_startable_operations();
  await vi.waitFor(() => {
    worker.heartbeat({ status: "running", role: "worker", last_error: null });
    expect(status(id)).toMatchObject({
      status: "unknown_after_app_server_exit", workerState: { status: "running" },
      executionObservation: { state: "unknown", currentStatus: null, connection: "disconnected",
        process: { state: "exited", signal: "SIGKILL", exitCode: null, exitedAt: expect.any(String) } },
      reconciliationState: { trustedTerminal: false }, slotState: { claimed: false }, pollRecommended: false,
    });
  }, { timeout: 2500 });
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  expect(status(id)).not.toHaveProperty("sessionResult");
  worker.schedule_startable_operations();
  expect(commands().filter(row => row.message === "kill with inherited pipe")).toHaveLength(1);
});

it("retains Pi claims after stdout EOF until actual exit, including unacknowledged prompts", async () => {
  const { worker, status, submit, wait, touch, storage, run } = pi();
  const id = submit("close pipe").operationId;
  worker.schedule_startable_operations();
  const task = worker.service.operation_tasks.get(id)!.promise;
  await wait("pipe-closed");
  try {
    await vi.waitFor(() => expect(status(id)).toMatchObject({
      status: "running", phase: "recovery_pending", slotState: { claimed: true }, pollRecommended: true,
      executionObservation: { state: "unknown", currentStatus: null, reason: "pi_ipc_closed",
        connection: "disconnected", process: { state: "running" } },
    }));
    expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(2);
  } finally {
    touch("exit-pi");
    await task;
  }
  expect(status(id)).toMatchObject({
    status: "unknown_after_app_server_exit", slotState: { claimed: false }, reconciliationState: { trustedTerminal: false },
    executionObservation: { reason: "pi_ipc_closed", process: { state: "exited", exitCode: 19, signal: null } },
  });
  expect(await run("exit before ack")).toMatchObject({
    status: "unknown_after_app_server_exit", attemptCount: 1, runnerState: { promptAcceptedAt: null },
    executionObservation: { process: { state: "exited", exitCode: 17, signal: null } },
    reconciliationState: { trustedTerminal: false },
  });
});

it("classifies settled output for each Pi turn independently of prior results, progress or caller budget", async () => {
  const { run, status, storage, connection } = pi();
  const first = await run("long result");
  expect(first.finalReport).toMatchObject({ truncated: true, originalChars: 200011 });
  expect(JSON.parse(storage.get_operation(first.operationId)!.final_report_json).text).toBe("x".repeat(200000) + "fixture end");
  const next = { operation_type: "send_message", chat_id: first.chatId };
  const reader = connection("client");
  for (const [label, expected, source, report] of [
    ["ignored", "failed", null, null], ["blank", "failed", null, null], ["tool", "completed", "tool", null],
    ["failed", "failed", "assistant", null], ["aborted", "interrupted", "assistant", null],
    ["earlier", "completed", "assistant", "Not JSON, but a result."],
    ["declared failure", "completed", "assistant", '{"status":"failed","ok":false}'],
  ] as const) {
    const settled = await run("receipt " + label, next);
    expect(settled, label).toMatchObject({
      status: expected, sessionResult: { produced: !!source, source }, queueState: { queueStatus: expected },
      turnStatus: { terminalEvidence: { trusted: true } }, progressEvents: [{ text: "fixture progress" }],
    });
    expect(settled.finalReport?.text ?? null).toBe(report);
    if (!source) expect(settled.lastError).toBe("no_session_result");
    const same = await reader.call("codex_get_operation_status", { operation_id: settled.operationId, progress_events: 0 });
    expect(same.sessionResult).toEqual(settled.sessionResult);
    expect(same.progressEvents).toBeUndefined();
  }
  expect(status(first.operationId).sessionResult).toEqual({ produced: true, source: "assistant" });
});

it("does not invent settlement for handled commands, failed negotiations, or blocked interactions", async () => {
  const { worker, run, commands } = pi();
  const handled = await run("handled");
  expect(handled).toMatchObject({ status: "completed", runnerState: { promptDisposition: "handled" } });
  expect(handled).not.toHaveProperty("sessionResult");
  expect(handled.turnStatus).not.toHaveProperty("terminalEvidence");
  const resume = await run("after", { operation_type: "send_message", chat_id: handled.chatId });
  expect(resume.finalReport.text).toMatch(/:after$/);
  for (const [message, options, detail] of [
    ["clamped", { provider: "fixture", model_id: "limited", thinking_level: "xhigh" }, "did not apply"],
    ["mismatch", { provider: "fixture", model_id: "mismatch" }, "did not confirm"],
    ["invalid", {}, "invalid or oversized"], ["approval", {}, "interaction blocked"],
  ] as const) {
    const failed = await run(message, options);
    expect(failed).toMatchObject({ status: "failed", attemptCount: 1, lastError: expect.stringContaining(detail) });
    expect(failed).not.toHaveProperty("finalReport");
    expect(failed.turnStatus).not.toHaveProperty("terminalEvidence");
  }
  worker.schedule_startable_operations();
  expect(worker.service.operation_tasks.size).toBe(0);
  expect(commands().filter(row => row.type === "prompt").map(row => row.message)).toEqual(["handled", "after", "invalid", "approval"]);
  expect(commands().some(row => row.type === "extension_ui_response")).toBe(false);
});

it("holds the interrupt command until Pi confirms actual settlement and never sends a queued cancellation", async () => {
  const { worker, client, submit, status, commands, wait, touch } = pi();
  const operation_id = submit("cancel").operationId;
  worker.schedule_startable_operations();
  await vi.waitFor(() => expect(status(operation_id).progressEvents?.length).toBe(1), { timeout: 4000 });
  const command = await client.call("codex_interrupt_turn", { operation_id });
  const interrupt = worker.process_worker_commands();
  try {
    await wait("abort-received");
    expect(status(operation_id).status).toBe("running");
    expect(client.storage.get_worker_command(command.commandId)?.status).toBe("running");
  } finally {
    touch("finish-abort");
    await interrupt;
  }
  expect(status(operation_id)).toMatchObject({ status: "interrupted", turnStatus: { terminalEvidence: { trusted: true } } });
  expect(client.storage.get_worker_command(command.commandId)?.status).toBe("completed");
  const queued = submit("queued").operationId;
  await client.call("codex_interrupt_turn", { operation_id: queued });
  await worker.process_worker_commands();
  worker.schedule_startable_operations();
  expect(status(queued)).toMatchObject({ status: "interrupted", attemptCount: 0 });
  expect(commands().map(row => row.type)).toEqual(["get_state", "prompt", "abort"]);
});

it("never retries a crashed Pi prompt or launches a remapped session", async () => {
  const { worker, client, connection, submit, status, root, storage } = pi();
  const inline = connection("inline");
  for (const lease_expires_at of [null, future_iso(-60)]) {
    const operation_id = submit("expired " + lease_expires_at).operationId;
    storage.update_operation(operation_id, {
      phase: "running", status: "running", attempt_count: 1, lease_owner: "gone", lease_expires_at, turn_id: "pi:" + operation_id,
    });
    expect((await client.call("codex_get_operation_status", { operation_id })).status).toBe("running");
    expect(await inline.call("codex_get_operation_status", { operation_id })).toMatchObject({
      status: "running", phase: "recovery_pending", attemptCount: 1, completedAt: null,
      lastError: expect.stringContaining("prompt was not retried"), slotState: { claimed: true },
      executionObservation: { state: "unknown", currentStatus: null, reason: "worker_lease_expired" },
      reconciliationState: { trustedTerminal: false }, pollRecommended: true,
    });
  }
  const id = submit("wrong target").operationId;
  const request = operation_request_from_row(storage.get_operation(id)!);
  storage.update_operation(id, { request_json: JSON.stringify({ ...request, chat_id: "pi:changed" }) });
  await worker.service.operations.run_operation(id);
  expect(status(id)).toMatchObject({ status: "failed", lastError: expect.stringContaining("session target changed") });
  expect(existsSync(join(root, "launches"))).toBe(false);
});

it("rechecks a Pi grant after setup but before sending the first prompt", async () => {
  const { worker, submit, storage } = pi();
  const { operationId } = submit("revoked");
  const runner = worker.service.pi_runner!;
  const original = runner.run.bind(runner);
  vi.spyOn(runner, "run").mockImplementation(options => original({
    ...options, before_prompt: () => {
      worker.service.config.bind_projects({});
      options.before_prompt();
    },
  }));
  await worker.service.operations.run_operation(operationId);
  expect(storage.get_operation(operationId)).toMatchObject({ status: "failed", turn_id: null, last_error: expect.stringContaining("binding") });
});

it("rejects unsupported Pi controls, leases and selections before dispatch", () => {
  const { submit, storage } = pi();
  for (const args of [
    { timeout_seconds: 0 }, { timeout_seconds: 1.2 }, { timeout_seconds: true }, { timeout_seconds: null },
    { sandbox: "read-only" }, { model: "codex" }, { approval_policy: "never" }, { collaboration_mode: "default" },
    { allow_historical_continuation: true }, { input_items: [] }, { provider: "fixture" }, { model_id: "chosen" },
    { thinking_level: "unsupported" }, { operation_type: "send_message", chat_id: "/foreign/session" },
    { operation_type: "steer_turn" }, { operation_type: "fork_thread" }, { chat_id: "pi:another" },
  ]) expect(() => submit("bad", args)).toThrow();
  expect(storage.list_operations()).toEqual([]);
});
