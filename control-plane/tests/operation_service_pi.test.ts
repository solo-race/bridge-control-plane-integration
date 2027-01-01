import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { future_iso, type Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { PROBE_AFTER_MS, PROBE_TIMEOUT_MS } from "../src/execution_observation.js";
import { operation_request_from_row } from "../src/operation_payloads.js";
import * as runtime from "../src/runtime_process.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker } from "../src/worker.js";
import { fixture_executable, service_fixture } from "./service_fixture.js";
import { windows_stdout_eof } from "./windows_stdout_fixture.js";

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

// Accelerate only the owner's quiet/probe/deadline clocks. The Pi fixture
// still runs in a real subprocess; all status reads use a passive client.
function quiet_turn(message: string, gate?: string) {
  const fixture = pi();
  const { worker, status, submit, touch, commands } = fixture;
  if (gate) touch(gate);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  onTestFinished(() => {
    vi.useRealTimers();
    for (const gate of ["finish-quiet", "release-probe", "release-ack", "release-settlement", "release-setup"]) touch(gate);
  });
  const id = submit(message, { timeout_seconds: 43200 }).operationId;
  worker.schedule_startable_operations();
  const done = worker.service.operation_tasks.get(id)!.promise;
  const read = () => status(id);
  const probes = () => commands().filter(cmd => cmd.type === "get_state" && cmd.id.startsWith(id + ":state:"));
  const seen = (expected: Payload) => vi.waitFor(() => expect(read().executionObservation).toMatchObject(expected), { timeout: 4000 });
  return { ...fixture, id, done, read, probes, seen };
}

it.each([["tool", "executing_tool"], ["background", "background"]])("observes quiet Pi %s activity without inventing progress", async (mode, stage) => {
  const { id, done, read, seen, probes, touch, worker } = quiet_turn("quiet " + mode);
  await seen({ state: "current", stage: mode === "tool" ? stage : "waiting_for_model",
    method: mode === "tool" ? "tool_execution_start" : "text_delta" });
  const { lastProgressAt } = read().executionObservation;
  for (const n of [1, 2]) {
    const prior = read().executionObservation.lastObservedAt;
    await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
    await vi.waitFor(() => expect(read().executionObservation.lastObservedAt).not.toBe(prior));
    expect(probes()).toHaveLength(n);
    expect(read()).toMatchObject({
      status: "running", phase: "running", slotState: { claimed: true }, reconciliationState: { trustedTerminal: false },
      executionObservation: { state: "current", currentStatus: "running", stage, method: "get_state", lastProgressAt,
        process: { state: "running" }, connection: "connected" },
    });
    expect(worker.service.operation_tasks.has(id)).toBe(true);
  }
  expect(probes()[0].id).not.toBe(probes()[1].id);
  touch("finish-quiet");
  await done;
  expect(read()).toMatchObject({ status: "completed", finalReport: { text: "deferred answer" }, slotState: { claimed: false } });
});

it.each([["idle", "pi_settlement_missing"], ["unsupported", "pi_state_unverified"], ["timeout", "pi_probe_timeout"]])(
  "holds Pi slot for %s probe until actual settlement, without retrying", async (mode, reason) => {
    const { id, done, read, seen, probes, touch, commands, worker, storage } = quiet_turn("quiet " + mode);
    await seen({ state: "current", method: mode === "idle" ? "agent_end" : "text_delta" });
    const { lastProgressAt, stage } = read().executionObservation;
    await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
    await vi.waitFor(() => expect(probes()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    await seen({ state: "unknown", currentStatus: null, reason, reasonAt: expect.any(String),
      lastProgressAt, stage: mode === "idle" ? "settling" : stage, connection: mode === "timeout" ? "unresponsive" : "connected" });
    await vi.advanceTimersByTimeAsync(20 * PROBE_AFTER_MS);
    worker.schedule_startable_operations();
    expect(read()).toMatchObject({ status: "running", phase: "recovery_pending", slotState: { claimed: true },
      pollRecommended: true, reconciliationState: { trustedTerminal: false },
      executionObservation: { reason, process: { state: "unknown" }, connection: "unknown" } });
    expect(read().finalReport).toBeUndefined();
    expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(2);
    expect(probes()).toHaveLength(1);
    expect(commands().filter(cmd => cmd.type === "prompt")).toHaveLength(1);
    touch("finish-quiet");
    await done;
    expect(read()).toMatchObject({ status: "completed", reconciliationState: { trustedTerminal: true },
      slotState: { claimed: false }, finalReport: { text: "deferred answer" } });
  },
);

it("does not consume untagged settlement from a different Pi session", async () => {
  const { done, read, seen, touch } = quiet_turn("quiet foreign");
  await seen({ method: "text_delta" });
  await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
  await seen({ state: "unknown", currentStatus: null, reason: "pi_session_mismatch" });
  expect(read().slotState.claimed).toBe(true);
  touch("finish-quiet");
  await done;
  expect(read()).toMatchObject({ status: "unknown_after_app_server_exit", slotState: { claimed: false },
    reconciliationState: { trustedTerminal: false }, executionObservation: { reason: "pi_session_mismatch", process: { state: "exited" } } });
  expect(read().finalReport).toBeUndefined();
});

it("recovers a late response on the original Pi reader and never reissues its prompt", async () => {
  const { done, read, seen, probes, touch, wait } = quiet_turn("quiet late");
  await seen({ method: "text_delta" });
  const { lastProgressAt } = read().executionObservation;
  await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
  await wait("probe-sent");
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  await seen({ reason: "pi_probe_timeout" });
  touch("release-probe");
  await seen({ state: "current", method: "get_state", lastProgressAt });
  expect(probes()).toHaveLength(1);
  expect(read().phase).toBe("running");
  touch("finish-quiet");
  await done;
  expect(read().status).toBe("completed");
});

it("does not let a delayed idle probe overwrite a newer Pi tool event", async () => {
  const { done, read, seen, probes, touch } = quiet_turn("quiet out-of-order");
  await seen({ method: "text_delta" });
  await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
  await seen({ method: "tool_execution_start" });
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  expect(read().executionObservation).toMatchObject({ stage: "executing_tool", state: "current", reason: null });
  expect(probes()).toHaveLength(1);
  touch("finish-quiet");
  await done;
  expect(read().status).toBe("completed");
});

it("does not claim an unacknowledged prompt is live or fail it on RPC delay", async () => {
  const { done, read, seen, commands, touch, wait } = quiet_turn("late ack");
  await wait("prompt-sent");
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  await seen({ state: "unknown", currentStatus: null, reason: "pi_prompt_unconfirmed" });
  expect(read()).toMatchObject({ phase: "recovery_pending", turnId: null, slotState: { claimed: true },
    runnerState: { promptAcceptedAt: null } });
  touch("release-ack");
  await done;
  expect(read()).toMatchObject({ status: "completed", reconciliationState: { trustedTerminal: true } });
  expect(commands().filter(cmd => cmd.type === "prompt")).toHaveLength(1);
});

it("marks stalled Pi setup as unverified and waits for the original reply before prompt dispatch", async () => {
  const { done, read, seen, commands, touch, wait } = quiet_turn("slow setup", "hold-setup");
  await wait("setup-sent");
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  await seen({ state: "unknown", currentStatus: null, reason: "pi_setup_unconfirmed" });
  expect(read()).toMatchObject({ phase: "recovery_pending", turnId: null, slotState: { claimed: true } });
  expect(commands().map(cmd => cmd.type)).toEqual(["get_state"]);
  touch("release-setup");
  await done;
  expect(read()).toMatchObject({ status: "completed", reconciliationState: { trustedTerminal: true } });
  expect(commands().map(cmd => cmd.type)).toEqual(["get_state", "prompt"]);
});

it("keeps the first early Pi settlement but requires the matching prompt receipt to deliver it", async () => {
  const { done, read, seen, touch, wait } = quiet_turn("early settlement");
  await wait("early-terminal");
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  await seen({ state: "unknown", reason: "pi_prompt_unconfirmed" });
  expect(read()).toMatchObject({ reconciliationState: { trustedTerminal: false }, slotState: { claimed: true } });
  expect(read().finalReport).toBeUndefined();
  touch("release-ack");
  await done;
  expect(read()).toMatchObject({ status: "completed", finalReport: { text: "original result" },
    reconciliationState: { trustedTerminal: true }, executionObservation: { method: "agent_settled" } });
});

it("delivers an interrupted Pi settlement before cleanup even if abort ACK is lost", async () => {
  const { id, done, read, seen, commands, worker, wait, touch, storage } = quiet_turn("cancel lost ack");
  await seen({ method: "text_delta" });
  expect(worker.service.pi_runner!.interrupt(id)).toBe(true);
  await wait("settled-without-ack");
  await seen({ method: "agent_settled", state: "terminal", currentStatus: "interrupted" });
  const terminal = read();
  expect(terminal).toMatchObject({ status: "interrupted", slotState: { claimed: false }, reconciliationState: { trustedTerminal: true } });
  expect(JSON.parse(storage.get_operation(id)!.result_json).interrupt).toEqual({
    requestedAt: expect.any(String), confirmedAt: terminal.completedAt,
  });
  expect(terminal.runnerState.interrupt).toEqual(JSON.parse(storage.get_operation(id)!.result_json).interrupt);
  expect(terminal.turnStatus.executionObservation).toEqual(terminal.executionObservation);
  expect(worker.service.operation_tasks.has(id)).toBe(true);
  touch("release-settlement");
  await done;
  expect(read().completedAt).toBe(terminal.completedAt);
  expect(commands().filter(cmd => cmd.type === "abort")).toHaveLength(1);
});

it.each(["owner", "peer"])("prefers the durable Pi settlement at the %s command deadline during cleanup", async who => {
  const { id, client, worker, read, seen, wait, touch, done, connection, storage } = quiet_turn("cancel lost ack");
  await seen({ method: "text_delta" });
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id: id, timeout_seconds: 1 });
  const command = worker.process_worker_commands();
  await wait("settled-without-ack");
  await seen({ state: "terminal", currentStatus: "interrupted" });
  if (who === "peer") {
    // The claim and receipt are recent, but neither resets the command budget.
    storage.run("UPDATE codex_worker_commands SET created_at = ? WHERE command_id = ?", [future_iso(-5), commandId]);
    await new CentralWorker(connection("worker")).process_worker_commands();
  } else {
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(await client.call("codex_get_worker_command_status", { command_id: commandId })).toMatchObject({
    status: "completed", commandTimedOut: false, result: {
      operationId: id, requestAccepted: false, interrupted: true, terminalConfirmed: true, status: "interrupted",
      interruptState: { confirmedAt: read().completedAt }, pollRecommended: false,
    },
  });
  touch("release-settlement");
  await Promise.all([done, command]);
  expect(storage.get_worker_command(commandId)?.status).toBe("completed");
});

it.each(["setup", "prompt"])("expires the Pi command while %s is in flight without ever sending a late abort", async mode => {
  const setup = mode === "setup";
  const { id, client, worker, read, done, commands, touch, wait } = quiet_turn("late ack", setup ? "hold-setup" : undefined);
  await wait(setup ? "setup-sent" : "prompt-sent");
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id: id, timeout_seconds: 1 });
  const interrupt = vi.spyOn(worker.service.pi_runner!, "interrupt");
  const command = worker.process_worker_commands();
  try {
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(1001);
    await command;
    expect(await client.call("codex_get_worker_command_status", { command_id: commandId })).toMatchObject({
      status: "timed_out", commandTimedOut: true, pollRecommended: false,
    });
    expect(read()).toMatchObject({ slotState: { claimed: true }, reconciliationState: { trustedTerminal: false } });
  } finally {
    touch("release-setup");
    touch("release-ack");
    touch("finish-abort");
  }
  await done;
  expect(read()).toMatchObject({ status: "completed", slotState: { claimed: false }, reconciliationState: { trustedTerminal: true } });
  expect(commands().map(command => command.type)).toEqual(["get_state", "prompt"]);
  expect(read().runnerState.interrupt).toBeFalsy();
  const final = await client.call("codex_get_worker_command_status", { command_id: commandId });
  expect(final.status).toBe("timed_out");
  expect(final.delivery).not.toHaveProperty("dispatchingAt");
});

it("does not send an expired inline interrupt when the Pi prompt is finally accepted", async () => {
  const { id, worker, read, done, commands, touch, wait } = quiet_turn("late ack");
  await wait("prompt-sent");
  try {
    const command = worker.service.call("codex_interrupt_turn", { operation_id: id, timeout_seconds: 1 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(await command).toMatchObject({ error: { code: "CODEX_SEND_FAILED" } });
    expect(read().slotState.claimed).toBe(true);
  } finally {
    touch("release-ack");
    touch("finish-abort");
  }
  await done;
  expect(read().status).toBe("completed");
  expect(commands().map(command => command.type)).toEqual(["get_state", "prompt"]);
});

it("revalidates Pi ownership before a deferred abort even when its original process is live", async () => {
  const { submit, worker, storage, commands, wait, touch } = pi();
  const id = submit("late ack").operationId;
  worker.schedule_startable_operations();
  const done = worker.service.operation_tasks.get(id)!.promise;
  const command = { check: vi.fn(), before_send: vi.fn(), mark: vi.fn() };
  try {
    await wait("prompt-sent");
    expect(worker.service.pi_runner!.interrupt(id, command)).toBe(true);
    storage.update_operation(id, { lease_owner: "successor", status: "running", phase: "running" });
  } finally {
    touch("release-ack");
    touch("finish-abort");
  }
  await done;
  expect(storage.get_operation(id)).toMatchObject({ lease_owner: "successor", status: "running", completed_at: null });
  expect(command.before_send).not.toHaveBeenCalled();
  expect(command.mark).not.toHaveBeenCalled();
  expect(commands().map(command => command.type)).toEqual(["get_state", "prompt"]);
});

it.each([
  ["late", "completed", "acknowledgedAt", "completed"],
  ["rejected", "failed", "rejectedAt", "completed"],
  ["exit without ack", "unknown", null, "unknown_after_app_server_exit"],
])("separates a %s Pi command receipt from the actual operation result", async (mode, commandStatus, field, result) => {
  const { submit, worker, client, status, commands } = pi();
  const operation_id = submit("cancel " + mode).operationId;
  worker.schedule_startable_operations();
  await vi.waitFor(() => expect(status(operation_id).executionObservation.method).toBe("text_delta"), { timeout: 4000 });
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id });
  await worker.process_worker_commands();
  const command = await client.call("codex_get_worker_command_status", { command_id: commandId });
  expect(command).toMatchObject({
    status: commandStatus, pollRecommended: false,
    delivery: { claimedAt: expect.any(String), dispatchingAt: expect.any(String), sentAt: expect.any(String) },
  });
  if (field) expect(command.delivery[field]).toEqual(expect.any(String));
  else {
    expect(command.delivery).not.toHaveProperty("acknowledgedAt");
    expect(command.delivery).not.toHaveProperty("rejectedAt");
  }
  expect(status(operation_id)).toMatchObject({ status: result, reconciliationState: { trustedTerminal: result === "completed" } });
  expect(commands().filter(cmd => cmd.type === "abort")).toHaveLength(1);
});

it("keeps a Pi ACK without settlement separate from command timeout and prohibits retransmission", async () => {
  const { id, client, worker, read, done, seen, commands } = quiet_turn("cancel ack only");
  await seen({ method: "text_delta" });
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id: id, timeout_seconds: 10 });
  const command = worker.process_worker_commands();
  await vi.waitFor(() => expect(read().runnerState.interrupt).toHaveProperty("acknowledgedAt"), { timeout: 4000 });
  await vi.advanceTimersByTimeAsync(10_000);
  await command;
  expect(await client.call("codex_get_worker_command_status", { command_id: commandId })).toMatchObject({
    status: "timed_out", delivery: { sentAt: expect.any(String), acknowledgedAt: expect.any(String) },
  });
  expect(read()).toMatchObject({ slotState: { claimed: true }, status: "running", reconciliationState: { trustedTerminal: false } });
  const duplicate = { check: vi.fn(), before_send: vi.fn(), mark: vi.fn() };
  expect(worker.service.pi_runner!.interrupt(id, duplicate)).toEqual({ alreadyRequested: true });
  expect(duplicate.before_send).not.toHaveBeenCalled();
  expect(duplicate.mark).not.toHaveBeenCalled();
  const second = await client.call("codex_interrupt_turn", { operation_id: id });
  await worker.process_worker_commands();
  const prior = await client.call("codex_get_worker_command_status", { command_id: second.commandId });
  expect(prior).toMatchObject({
    status: "completed", delivery: { reason: "already_requested" },
    result: { alreadyRequested: true, terminalConfirmed: false, requestAccepted: true, interrupted: false },
  });
  expect(prior.delivery).not.toHaveProperty("dispatchingAt");
  expect(prior.delivery).not.toHaveProperty("acknowledgedAt");
  worker.service.operation_tasks.get(id)!.controller.abort();
  await done;
  expect(read().status).toBe("unknown_after_app_server_exit");
  expect(commands().filter(cmd => cmd.type === "abort")).toHaveLength(1);
});

it.each([["late", "acknowledgedAt"], ["rejected", "rejectedAt"]])(
  "does not let a %s Pi abort overwrite a completion or poison the next turn", async (mode, field) => {
    const { worker, commands, storage, submit, status, run } = pi();
    const id = submit("cancel " + mode).operationId;
    worker.schedule_startable_operations();
    const done = worker.service.operation_tasks.get(id)!.promise;
    await vi.waitFor(() => expect(status(id).executionObservation.method).toBe("text_delta"), { timeout: 4000 });
    expect(worker.service.pi_runner!.interrupt(id)).toBe(true);
    expect(worker.service.pi_runner!.interrupt(id)).toBe(true);
    await done;
    const terminal = status(id);
    expect(terminal).toMatchObject({ status: "completed", finalReport: { text: "won the race" },
      reconciliationState: { trustedTerminal: true }, slotState: { claimed: false } });
    expect(JSON.parse(storage.get_operation(id)!.result_json).interrupt).toEqual({
      requestedAt: expect.any(String), [field]: expect.any(String),
    });
    const next = await run("next", { operation_type: "send_message", chat_id: terminal.chatId });
    expect(next).toMatchObject({ status: "completed", finalReport: { text: expect.stringMatching(/:next$/) } });
    expect(status(id)).toMatchObject({ status: "completed", completedAt: terminal.completedAt, latestReportHash: terminal.latestReportHash });
    expect(commands().filter(cmd => cmd.type === "abort")).toHaveLength(1);
  },
);

it.each(["ack only", "exit"])("does not infer Pi cancellation from %s when the budget expires", async mode => {
  const { id, done, read, seen, commands, worker, storage } = quiet_turn("cancel " + mode);
  await seen({ method: "text_delta" });
  expect(worker.service.pi_runner!.interrupt(id)).toBe(true);
  if (mode === "ack only") {
    await vi.waitFor(() => expect(JSON.parse(storage.get_operation(id)!.result_json).interrupt).toMatchObject({
      requestedAt: expect.any(String), acknowledgedAt: expect.any(String),
    }));
    expect(read()).toMatchObject({ status: "running", slotState: { claimed: true }, reconciliationState: { trustedTerminal: false } });
    // Let the real child answer its quiet probe before the simulated
    // deadline closes stdout underneath that write.
    await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
    await seen({ reason: "pi_settlement_missing" });
    await vi.advanceTimersByTimeAsync(43200 * 1000 - PROBE_AFTER_MS);
  }
  await done;
  const result = read();
  expect(result).toMatchObject({ status: "unknown_after_app_server_exit", slotState: { claimed: false }, pollRecommended: false,
    reconciliationState: { trustedTerminal: false }, executionObservation: { state: "unknown", currentStatus: null,
      process: { state: "exited", exitCode: mode === "exit" ? 23 : 0 } } });
  if (mode === "ack only") expect(result.executionObservation.reason).toBe("pi_deadline_expired");
  else await vi.advanceTimersByTimeAsync(43200 * 1000);
  expect(read().completedAt).toBe(result.completedAt);
  expect(JSON.parse(storage.get_operation(id)!.result_json).interrupt).not.toHaveProperty("confirmedAt");
  expect(commands().filter(cmd => cmd.type === "abort")).toHaveLength(1);
});

it("keeps Pi leases through agent_end, resumes the same session across worker restarts and refuses lost state", async () => {
  const { worker, client, storage, submit, run, status, connection, root, touch, commands } = pi();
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
  // The fixture's filesystem marker may arrive before its stdout was read.
  await vi.waitFor(() => expect(status(operationId).executionObservation.method).toBe("agent_end"), { timeout: 4000 });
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

it.each([
  ["late ack", "prompt-sent", "release-ack"],
  ["quiet tool", "quiet-started", "finish-quiet"],
  ["first", "agent-ended", "finish-first"],
  ["gated exit", "exit-ready", "finish-exit"],
  ["cancel gated", "abort-ready", "finish-ack"],
])("keeps the single Pi attempt across a real SQLite writer lock: %s", async (message, ready, release) => {
  const { worker, storage, submit, status, touch, wait, commands } = pi();
  const id = submit(message).operationId;
  worker.schedule_startable_operations();
  const done = worker.service.operation_tasks.get(id)!.promise;
  const interrupt = message === "cancel gated";
  if (message !== "late ack") await vi.waitFor(() => expect(status(id).runnerState.promptAcceptedAt).toBeTruthy(), { timeout: 4000 });
  if (interrupt) expect(worker.service.pi_runner!.interrupt(id)).toBe(true);
  await wait(ready);
  const exec = vi.spyOn(worker.service.storage.connection, "exec");
  storage.connection.exec("BEGIN IMMEDIATE");
  try {
    touch(release);
    // Both connections are real. Do not release a writer until the worker
    // has contended on it for longer than the ordinary sync write budget.
    await vi.waitFor(() => expect(exec.mock.results).toContainEqual(
      expect.objectContaining({ type: "throw", value: expect.objectContaining({ errcode: 5 }) }),
    ), { timeout: 4000 });
    await delay(550);
    expect(storage.get_operation(id)).toMatchObject({ attempt_count: 1, completed_at: null });
    expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(2);
  } finally {
    storage.connection.exec("ROLLBACK");
    exec.mockRestore();
  }
  if (interrupt) {
    try {
      await vi.waitFor(() => expect(status(id)).toMatchObject({
        status: "running", slotState: { claimed: true }, runnerState: {
          interrupt: { requestedAt: expect.any(String), acknowledgedAt: expect.any(String) },
        },
      }), { timeout: 4000 });
    } finally { touch("finish-abort"); }
  }
  await done;
  const result = status(id);
  if (interrupt) {
    expect(result).toMatchObject({ status: "interrupted", reconciliationState: { trustedTerminal: true } });
  } else if (message === "gated exit") {
    expect(result).toMatchObject({
      status: "unknown_after_app_server_exit", reconciliationState: { trustedTerminal: false },
      executionObservation: { process: { state: "exited", exitCode: 19 } },
    });
  } else {
    expect(result).toMatchObject({
      status: "completed", turnId: "pi:" + id, reconciliationState: { trustedTerminal: true },
      runnerState: { promptAcceptedAt: expect.any(String) },
      finalReport: { text: message === "quiet tool" ? "deferred answer" : expect.stringContaining(":" + message) },
    });
  }
  expect(result.slotState.claimed).toBe(false);
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  worker.schedule_startable_operations();
  expect(commands().map(command => command.type)).toEqual(["get_state", "prompt", ...(interrupt ? ["abort"] : [])]);
});

it.each(["cancel during setup", "handled"])("keeps the known Pi outcome after the receipt deadline: %s", { timeout: 15000 }, async message => {
  const { worker, storage, submit, status, touch, wait, commands } = pi();
  const owner = worker.service.storage;
  const cancel = message !== "handled";
  if (cancel) touch("hold-setup");
  const id = submit(message).operationId;
  const persist = owner.persist_receipt.bind(owner);
  vi.spyOn(owner, "persist_receipt").mockImplementationOnce(save => {
    storage.connection.exec("BEGIN IMMEDIATE");
    return persist(save);
  });
  worker.schedule_startable_operations();
  const done = worker.service.operation_tasks.get(id)!.promise;
  if (cancel) {
    await wait("setup-sent");
    expect(worker.service.pi_runner!.interrupt(id)).toBe(true);
    touch("release-setup");
  }
  try {
    await done;
    // The receipt stops one native slice short of 5s. Keep the writer
    // beyond that boundary, even though the original task has returned.
    await delay(250);
    expect(storage.get_operation(id)).toMatchObject({ status: "starting_turn", attempt_count: 1 });
    expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(2);
  } finally {
    storage.connection.exec("ROLLBACK");
  }
  worker.schedule_startable_operations();
  expect(status(id)).toMatchObject({
    status: cancel ? "interrupted" : "completed", slotState: { claimed: false }, attemptCount: 1,
    runnerState: cancel ? { promptAcceptedAt: null, interrupt: { confirmedAt: expect.any(String) } }
      : { promptAcceptedAt: expect.any(String), promptDisposition: "handled" },
  });
  expect(storage.get_operation(id)?.lease_owner).toBeNull();
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  expect(commands().map(command => command.type)).toEqual(cancel ? ["get_state"] : ["get_state", "prompt", "get_state"]);
});

it.each([
  ["setup", "failed", "ABORT"], ["answer", "completed", "ABORT"],
  ["exit before ack", "unknown_after_app_server_exit", "ABORT"], ["answer", "completed", "ROLLBACK"],
])("reconciles a rejected Pi final write after %s (%s, %s) without replay", async (message, expected, action) => {
  const { worker, storage, submit, commands, root, touch, status, connection } = pi();
  if (message === "setup") touch("startup-approval");
  const { operationId: id, threadId } = submit(message);
  storage.connection.exec(`CREATE TRIGGER reject_final BEFORE UPDATE ON codex_operations
    WHEN NEW.completed_at IS NOT NULL BEGIN SELECT RAISE(${action}, 'reject final'); END`);
  worker.schedule_startable_operations();
  try {
    await expect(worker.service.operation_tasks.get(id)!.promise).rejects.toMatchObject({ errcode: 1811 });
    // Poll through a separate client while the constraint still rejects
    // settlement. Runner seals even an untrusted terminal as unknown.
    const pending = {
      status: "running", pollRecommended: true, reconciliationState: { trustedTerminal: false },
      slotState: { claimed: false }, resourceLockState: { locks: [] },
    };
    expect(status(id)).toMatchObject(pending);
    expect(worker.service.worker.codex_get_queue_status({}).queueSummary.activeTurnSlots).toBe(0);
    // A status read begun before the receipt failure must not recreate the lock.
    expect(storage.ensure_thread_active_lock_for_operation(id, {
      thread_id: threadId, project_id: "own", worker_id: worker.worker_id, created_at: future_iso(-1), expires_at: future_iso(60),
    })).toBe(false);
    // Neither a recovery sweep nor a status read may reclaim the slot.
    storage.recover_startup_operations({ now: future_iso(3600) });
    worker.schedule_startable_operations();
    expect(status(id)).toMatchObject(pending);
    expect(storage.get_operation(id)).toMatchObject({
      status: "running", phase: "receipt_pending", lease_owner: null, completed_at: null,
    });
    expect(storage.get_operation_scheduling(id)).toMatchObject({ queue_status: "running", slot_claim_json: null });
    expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
    expect(worker.active_operations().some(row => row.operation_id === id)).toBe(false);
    if (action === "ROLLBACK") await worker.service.close();
  } finally {
    storage.connection.exec("DROP TRIGGER reject_final");
  }
  const owner = action === "ROLLBACK" ? new CentralWorker(connection("worker")) : worker;
  owner.schedule_startable_operations();
  expect(storage.get_latest_status_snapshot("pi_receipt")).toBeNull();
  expect(storage.get_operation(id)).toMatchObject({
    status: expected, attempt_count: 1, lease_owner: null, completed_at: expect.any(String),
  });
  expect(storage.get_operation_scheduling(id)).toMatchObject({ queue_status: expected, slot_claim_json: null });
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  expect(status(id)).toMatchObject({
    status: expected, pollRecommended: false, reconciliationState: { trustedTerminal: message === "answer" },
  });
  if (message === "answer") expect(status(id).finalReport.text).toMatch(/:answer$/);
  const sent = existsSync(join(root, "commands")) ? commands().filter(command => command.type === "prompt") : [];
  expect(sent).toHaveLength(message === "setup" ? 0 : 1);
});

it("settles a Pi claim directly when only the queued receipt fails", async () => {
  const { worker, storage, submit, status } = pi();
  const id = submit("answer").operationId;
  const db = worker.service.storage.connection;
  let attempts = 0;
  db.function("reject_once", () => Number(++attempts === 1));
  db.exec(`CREATE TEMP TRIGGER reject_final BEFORE UPDATE OF completed_at ON codex_operations
    WHEN NEW.completed_at IS NOT NULL AND reject_once() BEGIN SELECT RAISE(ABORT, 'reject once'); END`);
  worker.schedule_startable_operations();
  await expect(worker.service.operation_tasks.get(id)!.promise).rejects.toMatchObject({ errcode: 1811 });
  expect(status(id)).toMatchObject({
    status: "completed", slotState: { claimed: false }, finalReport: { text: expect.stringMatching(/:answer$/) },
  });
  expect(storage.get_operation(id)?.lease_owner).toBeNull();
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
});

it("does not turn a SQLite progress error into a failed Pi turn", async () => {
  const { worker, storage, submit, status } = pi();
  const id = submit("answer").operationId;
  storage.connection.exec(`CREATE TRIGGER reject_progress BEFORE UPDATE OF execution_json ON codex_operations
    WHEN NEW.execution_json ->> 'method' = 'agent_end' BEGIN SELECT RAISE(ABORT, 'reject progress'); END`);
  worker.schedule_startable_operations();
  await expect(worker.service.operation_tasks.get(id)!.promise).rejects.toMatchObject({ errcode: 1811 });
  expect(storage.get_operation(id)).toMatchObject({ status: "completed", lease_owner: null });
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  expect(status(id).finalReport.text).toMatch(/:answer$/);
});

it("releases an unstarted Pi slot when the executor cannot renew its scheduler lease", async () => {
  const { worker, storage, submit, root } = pi();
  const id = submit("not sent").operationId;
  worker.schedule_startable_operations();
  storage.connection.exec(`CREATE TRIGGER reject_renew BEFORE UPDATE OF lease_owner ON codex_operations
    WHEN NEW.lease_owner IS NOT NULL BEGIN SELECT RAISE(ABORT, 'reject renew'); END`);
  await expect(worker.service.operation_tasks.get(id)!.promise).rejects.toMatchObject({ errcode: 1811 });
  expect(storage.get_operation(id)).toMatchObject({ status: "queued", lease_owner: null, attempt_count: 0 });
  expect(storage.get_operation_scheduling(id)).toMatchObject({ queue_status: "queued", slot_claim_json: null });
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  expect(existsSync(join(root, "launches"))).toBe(false);
});

it("releases the swept Pi claim when the original attempt proves it never launched", async () => {
  const { worker, storage, submit, root } = pi();
  const id = submit("not sent").operationId;
  const owner = worker.service.storage;
  const increment = owner.increment_operation_attempt.bind(owner);
  vi.spyOn(owner, "increment_operation_attempt").mockImplementationOnce((id, options) => {
    const claimed = increment(id, options);
    storage.recover_expired_pi_operations({ now: future_iso(3600) });
    expect(storage.get_operation(id)?.phase).toBe("recovery_pending");
    return claimed;
  });
  worker.schedule_startable_operations();
  await worker.service.operation_tasks.get(id)!.promise;
  expect(storage.get_operation(id)).toMatchObject({ status: "failed", lease_owner: null, attempt_count: 1 });
  expect(storage.get_operation_scheduling(id)).toMatchObject({ queue_status: "failed", slot_claim_json: null });
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  expect(existsSync(join(root, "launches"))).toBe(false);
});

it("flushes a known Pi outcome on clean shutdown before the next scheduling pass", async () => {
  const { worker, status, run, commands } = pi();
  const owner = worker.service.storage;
  const persist = owner.persist_receipt.bind(owner);
  vi.spyOn(owner, "persist_receipt").mockImplementationOnce(persist)
    .mockRejectedValueOnce(Object.assign(new Error("database is locked"), { errcode: 5 }));
  const { operationId: id } = await run("handled");
  expect(status(id)).toMatchObject({ status: "running", slotState: { claimed: true } });
  await worker.service.close();
  expect(status(id)).toMatchObject({ status: "completed", slotState: { claimed: false }, attemptCount: 1 });
  expect(commands().filter(command => command.type === "prompt")).toHaveLength(1);
});

it("does not apply a delayed Pi outcome to a replacement worker's lease", async () => {
  const { worker, storage, status, run, commands } = pi();
  const owner = worker.service.storage;
  const persist = owner.persist_receipt.bind(owner);
  vi.spyOn(owner, "persist_receipt").mockImplementationOnce(persist)
    .mockRejectedValueOnce(Object.assign(new Error("database is locked"), { errcode: 5 }));
  const { operationId: id } = await run("handled");
  expect(status(id)).toMatchObject({ status: "running", slotState: { claimed: true } });
  storage.update_operation(id, { lease_owner: "replacement", lease_expires_at: future_iso(120) });
  worker.schedule_startable_operations();
  expect(status(id)).toMatchObject({
    status: "running", slotState: { claimed: true }, leaseState: { leaseOwner: "replacement" }, attemptCount: 1,
  });
  expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(2);
  expect(commands().filter(command => command.type === "prompt")).toHaveLength(1);
});

it("owns the Pi session at dispatch without a scheduler pass or a status reader", async () => {
  const { worker, storage, submit, wait, touch, commands } = pi();
  const { operationId, threadId } = submit("late ack");
  const done = worker.service.operations.run_operation(operationId);
  try {
    await wait("prompt-sent");
    expect(storage.get_operation(operationId)).toMatchObject({ status: "starting_turn", attempt_count: 1 });
    expect(storage.list_resource_locks({ operation_id: operationId })).toMatchObject([{
      lock_key: `thread:${threadId}:active-turn`, thread_id: threadId, worker_id: worker.worker_id,
    }]);
  } finally {
    touch("release-ack");
    await done;
  }
  expect(commands().filter(command => command.type === "prompt")).toHaveLength(1);
  expect(storage.list_resource_locks({ operation_id: operationId })).toEqual([]);
});

it("does not dispatch Pi through another operation's session lock", async () => {
  const { worker, storage, submit, root } = pi();
  const { operationId, threadId } = submit("another owner");
  storage.ensure_thread_active_lock_for_operation("other", {
    thread_id: threadId, project_id: "own", worker_id: "other-worker", created_at: future_iso(-1), expires_at: future_iso(60),
  });
  await worker.service.operations.run_operation(operationId);
  expect(existsSync(join(root, "launches"))).toBe(false);
  expect(storage.get_operation(operationId)).toMatchObject({ status: "failed", lease_owner: null, turn_id: null });
  expect(storage.list_resource_locks()).toMatchObject([{ operation_id: "other", worker_id: "other-worker" }]);
});

it("records a busy Pi starting transition as a pre-dispatch failure", async () => {
  const { worker, storage, submit, status, root } = pi();
  const id = submit("no launch").operationId;
  const owner = worker.service.storage;
  const increment = owner.increment_operation_attempt.bind(owner);
  vi.spyOn(owner, "increment_operation_attempt").mockImplementationOnce((id, options) => {
    const claimed = increment(id, options);
    storage.connection.exec("BEGIN IMMEDIATE");
    setTimeout(() => storage.connection.exec("ROLLBACK"), 600);
    return claimed;
  });
  worker.schedule_startable_operations();
  await worker.service.operation_tasks.get(id)!.promise;
  worker.schedule_startable_operations();
  expect(status(id)).toMatchObject({
    status: "failed", attemptCount: 1, slotState: { claimed: false }, lastError: expect.stringMatching(/locked|busy/i),
    runnerState: { promptAcceptedAt: null },
  });
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
  expect(existsSync(join(root, "launches"))).toBe(false);
});

it("includes an expired prompt receipt in a later trusted Pi settlement without retrying", async () => {
  const { worker, commands, run } = pi();
  vi.spyOn(worker.service.storage, "persist_receipt").mockRejectedValueOnce(Object.assign(new Error("database is locked"), { errcode: 5 }));
  expect(await run("original")).toMatchObject({
    status: "completed", runnerState: { promptAcceptedAt: expect.any(String) },
    reconciliationState: { trustedTerminal: true }, finalReport: { text: expect.stringMatching(/:original$/) },
  });
  expect(commands().map(command => command.type)).toEqual(["get_state", "prompt"]);
});

it("does not replay after loss of ownership and accepts the original Pi settlement exactly once", async () => {
  const { worker, storage, submit, status, touch, connection, commands } = pi();
  const id = submit("first", { client_request_id: "lost-owner" }).operationId;
  worker.schedule_startable_operations();
  const dispatched = worker.service.operation_tasks.get(id)!.promise;
  await vi.waitFor(() => expect(status(id).executionObservation.method).toBe("agent_end"), { timeout: 4000 });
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

it.each(["stop", "protocol error", "protocol error and busy receipt", "rejected hold"])("retains the Pi claim after %s if only the launcher exited", async cause => {
  const { worker, id, read, seen, touch, storage, done } = quiet_turn("first");
  await seen({ method: "agent_end" });
  const child = worker.service.pi_runner!["sessions"].get(id)!.child!;
  const forced = vi.spyOn(runtime, "force_stop_runtime").mockImplementationOnce(async () => {
    touch("finish-first");
    return false;
  });
  onTestFinished(() => { forced.mockRestore(); touch("finish-first"); });
  vi.spyOn(child, "kill").mockReturnValue(true); // The launcher survives the grace period.
  if (cause === "protocol error and busy receipt") {
    vi.spyOn(worker.service.storage, "persist_receipt").mockRejectedValueOnce(Object.assign(new Error("database is locked"), { errcode: 5 }));
  }
  if (cause === "rejected hold") storage.connection.exec(`CREATE TRIGGER reject_hold BEFORE UPDATE ON codex_operations
    WHEN NEW.phase = 'recovery_pending' BEGIN SELECT RAISE(ABORT, 'reject hold'); END`);
  const settled = cause === "rejected hold" ? expect(done).rejects.toMatchObject({ errcode: 1811 }) : done;
  if (cause === "stop") worker.service.operation_tasks.get(id)!.controller.abort();
  else child.stdout.push(Buffer.from("invalid json\n"));
  await vi.waitFor(() => expect(child.stdin.writableEnded).toBe(true));
  await vi.advanceTimersByTimeAsync(2000);
  await settled;
  if (cause === "rejected hold") storage.connection.exec("DROP TRIGGER reject_hold");
  expect(forced).toHaveBeenCalledWith(child);
  worker.schedule_startable_operations();
  worker.cleanup_terminal_locks();
  expect(read()).toMatchObject({
    status: "running", phase: "recovery_pending", slotState: { claimed: true },
    executionObservation: { state: "unknown", reason: "pi_exit_unconfirmed" },
  });
  expect(storage.get_operation(id)?.lease_owner).toBeNull();
  expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(2);
});

it("retains Pi claims after stdout EOF until actual exit, including unacknowledged prompts", async () => {
  const { worker, status, submit, wait, touch, storage, run } = pi();
  const id = submit("close pipe").operationId;
  worker.schedule_startable_operations();
  const task = worker.service.operation_tasks.get(id)!.promise;
  try {
    await wait("pipe-closed");
    if (process.platform === "win32") {
      await vi.waitFor(() => expect(status(id).executionObservation).toMatchObject({ method: "text_delta" }));
      await windows_stdout_eof(worker.service.pi_runner!["sessions"].get(id)!.child!);
    }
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
  expect(await run("truncated settlement")).toMatchObject({
    status: "unknown_after_app_server_exit", reconciliationState: { trustedTerminal: false },
    executionObservation: { state: "unknown", process: { state: "exited", exitCode: 0 } },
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
  const { worker, client, submit, status, commands, wait, touch, connection } = pi();
  const operation_id = submit("cancel").operationId;
  worker.schedule_startable_operations();
  await vi.waitFor(() => expect(status(operation_id).progressEvents?.length).toBe(1), { timeout: 4000 });
  const command = await client.call("codex_interrupt_turn", { operation_id });
  const other = new CentralWorker(connection("worker"));
  await other.process_worker_commands();
  expect(client.storage.get_worker_command(command.commandId)?.status).toBe("queued");
  expect(other.service.app_server).toBeNull();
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

it("cannot increment a successor's Pi attempt after losing the lease before dispatch", async () => {
  const { submit, worker, storage, status } = pi();
  const id = submit("one attempt only").operationId;
  const owner = worker.service.storage;
  const claim = owner.acquire_operation_lease.bind(owner);
  vi.spyOn(owner, "acquire_operation_lease").mockImplementationOnce((id, opts) => {
    const old = claim(id, opts);
    expect(old?.attempt_count).toBe(0);
    // A second connection won and accepted the sole attempt while the
    // original process was paused immediately after its lease acquisition.
    storage.update_operation(id, { lease_expires_at: future_iso(-1) });
    expect(storage.acquire_operation_lease(id, { ...opts, lease_owner: "successor" })).toBeTruthy();
    storage.update_operation(id, { status: "running", phase: "running", attempt_count: 1, turn_id: "pi:" + id });
    return old;
  });
  const run = vi.spyOn(worker.service.pi_runner!, "run");
  await worker.service.operations.run_operation(id);
  expect(status(id)).toMatchObject({ status: "running", attemptCount: 1, leaseState: { leaseOwner: "successor" } });
  expect(run).not.toHaveBeenCalled();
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

it("keeps observed Pi test failures separate from successful natural language delivery", async () => {
  const { run, connection } = pi();
  const result = await run("receipt tests");
  expect(result).toMatchObject({ status: "completed", finalReport: { text: "Reported completion" },
    executionEvidence: { truncated: false, actions: [
      { kind: "command", test: "node --test", exitCode: 1, outcome: "failed" },
      { kind: "command", test: "pytest", exitCode: null, outcome: "unknown" },
    ] } });
  expect(JSON.stringify(result.executionEvidence)).not.toContain("private-file");
  const again = await connection("client").call("codex_get_operation_status", { operation_id: result.operationId, progress_events: 0 });
  expect(again.executionEvidence).toEqual(result.executionEvidence);
});
