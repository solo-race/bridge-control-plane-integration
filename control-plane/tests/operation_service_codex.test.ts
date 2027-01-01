import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { future_iso, type Payload } from "../src/common.js";
import { operation_request_from_row } from "../src/operation_payloads.js";
import { ToolService } from "../src/tools.js";
import { service_fixture } from "./service_fixture.js";

function worker() {
  const fixture = service_fixture({ execution_mode: "worker" });
  const { service, project_id } = fixture;
  const { operations } = service;
  const submit = (args: Payload = {}) =>
    operations.codex_submit_task({ operation_type: "start_chat", project_id, message: "fixture work", ...args });
  const status = (operation_id: string) => operations.codex_get_operation_status({ operation_id });
  const run = async (args: Payload = {}) => {
    const id = submit(args).operationId;
    await operations.run_operation(id);
    return status(id);
  };
  const settle = (turn_id: string, text: string) => {
    service.app_server!.tracker.record_event({ method: "turn/completed", params: {
      turnId: turn_id, threadId: "thread",
      turn: { id: turn_id, status: "completed", items: [{ type: "agentMessage", text }] },
    } });
  };
  return { ...fixture, operations, submit, status, run, settle };
}

it.each(["thread", "rejection"])("persists the %s receipt after a competing writer releases, without repeating the RPC", async kind => {
  const { service, operations, submit, storage } = worker();
  const client = await service.app();
  const { operationId } = submit({ message: kind === "rejection" ? "reject start" : "hold" });
  const lock = new DatabaseSync(storage.path);
  const original = client.thread_start.bind(client);
  const start = vi.spyOn(client, "thread_start").mockImplementation(async args => {
    const result = await original(args);
    if (kind === "thread") lock.exec("BEGIN IMMEDIATE");
    return result;
  });
  const send = client.turn_start.bind(client);
  const turns = vi.spyOn(client, "turn_start").mockImplementation(args => send({
    ...args, before_write: (id, generation) => {
      args.before_write!(id, generation);
      if (kind === "rejection") lock.exec("BEGIN IMMEDIATE");
    },
  }));
  const task = operations.run_operation(operationId);
  try {
    await vi.waitFor(() => expect(lock.isTransaction).toBe(true));
    expect(storage.get_operation(operationId)?.turn_id).toBeNull();
  } finally {
    lock.close();
    await task;
  }
  expect(storage.get_operation(operationId)).toMatchObject({
    thread_id: "thread", attempt_count: 1, lease_owner: null,
    ...(kind === "rejection" ? { status: "failed", last_error: "Rejected prompt." } : { status: "running", turn_id: expect.any(String) }),
  });
  expect(start).toHaveBeenCalledOnce();
  expect(turns).toHaveBeenCalledOnce();
});

it("dispatches an inline operation only once and preserves adjacent completion frames before registration", async () => {
  const { service, project_id, storage } = service_fixture();
  const client = await service.app();
  const start = vi.spyOn(client, "thread_start");
  const args = { operation_type: "start_chat", project_id, message: "immediate", client_request_id: "inline-1" };
  const submitted = await service.call("codex_submit_task", args);
  const operation_id = submitted.operationId;
  const task = service.operation_tasks.get(operation_id)!;
  expect(task).toBeDefined();
  service.operations.schedule_recoverable_operations();
  expect(service.operation_tasks.get(operation_id)).toBe(task);
  await task.promise;
  expect(service.operation_tasks.size).toBe(0);
  expect(await service.call("codex_get_operation_status", { operation_id })).toMatchObject({
    status: "completed", sessionResult: { produced: true, source: "assistant" },
    finalReport: { text: "already done" }, pollRecommended: false, leaseState: { state: "none" },
  });
  expect(await service.call("codex_submit_task", args)).toMatchObject({ operationId: operation_id, idempotent: true });
  expect(start).toHaveBeenCalledTimes(1);
  expect(storage.get_prompt_submission_by_operation(operation_id)).toMatchObject({ status: "completed" });
});

it("forwards model, image and schema options and persists structured output for a resumed session", async () => {
  const { service, run, settle, status, storage, project } = worker();
  const client = await service.app();
  const start = vi.spyOn(client, "thread_start"), resume = vi.spyOn(client, "thread_resume");
  const turns = vi.spyOn(client, "turn_start");
  const model = "test-model", reasoning_effort = "high";
  const output_schema = {
    type: "object", additionalProperties: false, required: ["summary"], properties: { summary: { type: "string" } },
  };
  const path = join(project, "image.jpg");
  writeFileSync(path, "file");
  const input_items = [{ type: "localImage", path }, { type: "image", url: "https://images.invalid/hidden.png", detail: "high" }];
  const first = await run({ model, reasoning_effort, output_schema, input_items, title: "new thread" });
  expect(first).toMatchObject({ threadId: "thread", status: "running", outputSchemaState: { parseStatus: "pending" } });
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ cwd: project, model, reasoning_effort }));
  expect(turns.mock.calls[0][0]).toMatchObject({
    model, effort: reasoning_effort, output_schema, input_items: [
      { type: "text", text: "fixture work" }, { type: "localImage", path, detail: "auto" }, input_items[1],
    ],
  });
  settle(first.turnId, '{"summary":"done"}');
  const completed = status(first.operationId);
  expect(completed).toMatchObject({
    status: "completed", finalReport: { structured: { summary: "done" }, structuredStatus: "parsed", structuredParseStatus: "valid_json" },
    outputSchemaState: { parseStatus: "valid_json" },
  });
  expect(completed.latestReportHash).toBe(storage.get_operation(first.operationId)?.latest_report_hash);
  const next = await run({ operation_type: "send_message", chat_id: "thread", message: "follow up", model, reasoning_effort });
  expect(next, next.lastError).toMatchObject({ threadId: "thread", status: "running" });
  expect(next.turnId).not.toBe(first.turnId);
  expect(resume).toHaveBeenCalledWith("thread", project, 300, { model, reasoning_effort, sandbox_policy: null, approval_policy: null });
  expect(start).toHaveBeenCalledTimes(1);
});

it("uses configured Plan Mode defaults without elevating an explicit read-only request", async () => {
  const { service, config, run, settle } = worker();
  const turns = vi.spyOn(await service.app(), "turn_start");
  config.inherit_permissions = false;
  config.default_approval_policy = "never";
  config.default_sandbox_policy = { type: "dangerFullAccess" };
  const requested = { sandbox: "read-only", approval_policy: "on-request" };
  const plan = await run({ ...requested, collaboration_mode: "plan" });
  expect(plan).toMatchObject({
    effectiveSandbox: "read-only", requestedSandbox: "read-only", effectiveApprovalPolicy: "on-request",
    requestedApprovalPolicy: "on-request", runtimePolicyAdjusted: false,
  });
  expect(turns.mock.calls[0][0]).toMatchObject({
    sandbox_policy: { type: "readOnly" }, approval_policy: "on-request", collaboration_mode: { mode: "plan" },
  });
  settle(plan.turnId, "draft");
  await run({ ...requested, message: "ordinary" });
  expect(turns.mock.calls[1][0]).toMatchObject({ sandbox_policy: { type: "readOnly" }, approval_policy: "on-request" });
  await run({ collaboration_mode: "plan", message: "configured" });
  expect(turns.mock.calls[2][0]).toMatchObject({ sandbox_policy: { type: "dangerFullAccess" }, approval_policy: "never" });
});

it("persists each inherited or overridden field through the real start and resume RPCs, terminal poll and replay", async () => {
  const { service, config, run, settle, submit } = worker();
  config.allowed_sandboxes = ["workspace-write", "danger-full-access"];
  config.allowed_approval_policies = ["never", "on-request"];
  const client = await service.app();
  const turns = vi.spyOn(client, "turn_start");
  const native = await run();
  expect(native.runtimePolicy).toMatchObject({
    source: "codex", requestedSandbox: null, requestedApprovalPolicy: null, effectiveSandbox: null, effectiveApprovalPolicy: null,
    appliedSource: "thread/start", appliedSandbox: "workspace-write", appliedApprovalPolicy: "on-request",
  });
  expect(turns.mock.calls[0][0]).toMatchObject({ sandbox_policy: null, approval_policy: null });
  settle(native.turnId, "native");
  const args = { operation_type: "send_message", chat_id: "thread", message: "explicit", sandbox: "danger-full-access",
    client_request_id: "override" };
  const full = await run(args);
  expect(full.runtimePolicy).toMatchObject({
    source: "codex", requestedSandbox: "danger-full-access", effectiveSandbox: "danger-full-access", requestedApprovalPolicy: null,
    effectiveApprovalPolicy: null, appliedSource: "thread/resume", appliedSandbox: "danger-full-access", appliedApprovalPolicy: "on-request",
  });
  expect(turns.mock.calls[1][0]).toMatchObject({ sandbox_policy: { type: "dangerFullAccess" }, approval_policy: null });
  settle(full.turnId, "done");
  expect(await service.call("codex_get_operation_status", { operation_id: full.operationId })).toMatchObject({
    status: "completed", runtimePolicy: full.runtimePolicy,
  });
  expect(submit(args)).toMatchObject({ idempotent: true, runtimePolicy: full.runtimePolicy });
  const approval = await run({ message: "partial", approval_policy: "never" });
  expect(approval.runtimePolicy).toMatchObject({
    requestedSandbox: null, effectiveSandbox: null, appliedSandbox: "workspace-write", appliedApprovalPolicy: "never",
  });
  expect(turns.mock.calls[2][0]).toMatchObject({ sandbox_policy: null, approval_policy: "never" });
  expect(turns).toHaveBeenCalledTimes(3);
});

it("passes the confirmed workspace policy to the turn without publishing its local details", async () => {
  const { service, storage, run } = worker();
  const client = await service.app();
  const sandbox = { type: "workspaceWrite", writableRoots: ["private-root"], networkAccess: false, excludeTmpdirEnvVar: true };
  vi.spyOn(client, "thread_start").mockResolvedValueOnce({ thread: { id: "thread" }, sandbox, approvalPolicy: "untrusted" });
  const turns = vi.spyOn(client, "turn_start");
  const opened = await run({ sandbox: "workspace-write" });
  expect(opened).toMatchObject({
    status: "running", runtimePolicy: { appliedSandbox: "workspace-write", appliedApprovalPolicy: "untrusted" },
  });
  expect(turns.mock.calls[0][0].sandbox_policy).toEqual(sandbox);
  expect(storage.get_operation(opened.operationId)?.request_json).not.toContain("private-root");
  expect(JSON.stringify(await service.call("codex_get_operation_status", { operation_id: opened.operationId })))
    .not.toContain("private-root");
});

it.each([true, false])("keeps missing inherited evidence unknown; requires confirmation for local limits (%s)", async restricted => {
  const { service, config, run } = worker();
  if (restricted) config.allowed_approval_policies = ["on-request"];
  const client = await service.app();
  vi.spyOn(client, "thread_start").mockResolvedValueOnce({ thread: { id: "thread" }, params: { approvalPolicy: "on-request" } });
  const turns = vi.spyOn(client, "turn_start");
  expect(await run()).toMatchObject({
    status: restricted ? "failed" : "running",
    runtimePolicy: { requestedApprovalPolicy: null, effectiveApprovalPolicy: null, appliedApprovalPolicy: null, appliedSandbox: null },
    ...(restricted && { lastError: expect.stringContaining("approval_policy=unknown") }),
  });
  expect(turns).toHaveBeenCalledTimes(restricted ? 0 : 1);
});

it.each([
  [{ sandbox: { type: "readOnly", writableRoots: ["private"] }, approvalPolicy: "never" }, "read-only", "never"],
  [{ sandbox: { type: "dangerFullAccess" }, approvalPolicy: "on-request" }, "danger-full-access", "on-request"],
  [{ params: { sandbox: "danger-full-access", approvalPolicy: "never" } }, null, null],
  [{ sandbox: { type: "future" }, approvalPolicy: { granular: "private" } }, null, null],
] as const)("rejects unconfirmed or mismatched App Server permissions without input or retry: %j", async (reply, appliedSandbox, appliedApprovalPolicy) => {
  const { service, run, storage, operations } = worker();
  const client = await service.app();
  const start = vi.spyOn(client, "thread_start").mockResolvedValueOnce({ thread: { id: "thread" }, ...reply });
  const turns = vi.spyOn(client, "turn_start");
  const failed = await run({ sandbox: "danger-full-access", approval_policy: "never" });
  expect(failed).toMatchObject({
    status: "failed", turnId: null, attemptCount: 1, lastError: expect.stringContaining("App Server thread/start"),
    turnStatus: null, reconciliationState: {
      trustedTerminal: true, terminalEvidenceSource: "operation.pre_turn_rejection", terminalEventAt: failed.completedAt,
      preTurnRejection: { code: "CODEX_PERMISSION_DENIED", field: appliedSandbox === "danger-full-access" ? "approval_policy" : "sandbox" },
    },
    runtimePolicy: { requestedSandbox: "danger-full-access", effectiveSandbox: "danger-full-access", appliedSandbox,
      appliedApprovalPolicy, appliedSource: "thread/start" },
  });
  expect(JSON.stringify(failed.runtimePolicy)).not.toContain("private");
  expect(JSON.stringify(failed.reconciliationState)).not.toContain("private");
  expect(await service.call("codex_get_operation_status", { operation_id: failed.operationId, include_controls: true }))
    .toMatchObject({ turnStatus: null, reconciliationState: failed.reconciliationState, runtimePolicy: failed.runtimePolicy });
  expect(storage.get_prompt_submission_by_operation(failed.operationId)?.status).toBe("failed");
  await operations.run_operation(failed.operationId);
  expect(start).toHaveBeenCalledTimes(1);
  expect(turns).not.toHaveBeenCalled();
});

it("rechecks local authorization on dispatch and on inherited receipts", async () => {
  const { service, config, submit, operations, status, run } = worker();
  const client = await service.app();
  const start = vi.spyOn(client, "thread_start"), turns = vi.spyOn(client, "turn_start");
  const queued = submit({ sandbox: "danger-full-access" });
  config.allowed_sandboxes = ["read-only"];
  await operations.run_operation(queued.operationId);
  expect(status(queued.operationId)).toMatchObject({
    status: "failed", lastError: expect.stringContaining("Local policy denies sandbox"),
    reconciliationState: { trustedTerminal: true, preTurnRejection: { code: "CODEX_PERMISSION_DENIED", field: "sandbox" } },
  });
  expect(start).not.toHaveBeenCalled();
  expect(await run({ message: "inherit" })).toMatchObject({
    status: "failed", runtimePolicy: { appliedSandbox: "workspace-write", requestedSandbox: null },
  });
  expect(turns).not.toHaveBeenCalled();
});

it.each(["start_chat", "fork_thread"])("does not retry an explicit %s permissions rejection from App Server", async operation_type => {
  const { service, project, run, operations } = worker();
  const client = await service.app();
  const turns = vi.spyOn(client, "turn_start");
  const request = vi.spyOn(client, operation_type === "start_chat" ? "thread_start" : "thread_fork");
  const failed = await run({ operation_type, model: "reject-permissions", sandbox: "danger-full-access",
    ...(operation_type === "fork_thread" && { source_thread_id: "source", cwd: project }) });
  expect(failed).toMatchObject({
    status: "failed", turnId: null, lastError: "Managed sandbox denies Full Access.",
    reconciliationState: {
      trustedTerminal: true, terminalEvidenceSource: "operation.pre_turn_rejection", terminalEventAt: failed.completedAt,
      preTurnRejection: { code: "CODEX_SEND_FAILED", method: operation_type === "start_chat" ? "thread/start" : "thread/fork" },
    },
    runtimePolicy: { effectiveSandbox: "danger-full-access", appliedSandbox: null, appliedSource: null },
  });
  await operations.run_operation(failed.operationId);
  expect(request).toHaveBeenCalledTimes(1);
  expect(turns).not.toHaveBeenCalled();
});

it.each(["untyped-error", "conflicting-error"])("does not infer a trusted refusal from %s", async model => {
  const { service, run } = worker();
  const turns = vi.spyOn(await service.app(), "turn_start");
  const failed = await run({ model, sandbox: "danger-full-access" });
  expect(failed).toMatchObject({
    status: "failed", turnId: null, lastError: "CODEX_PERMISSION_DENIED",
    reconciliationState: { trustedTerminal: false, terminalEventAt: null },
    runtimePolicy: { effectiveSandbox: "danger-full-access", appliedSandbox: null, appliedSource: null },
  });
  expect(failed.reconciliationState.preTurnRejection).toBeUndefined();
  expect(turns).not.toHaveBeenCalled();
});

it("requires the resumed thread's own confirmation, not the previous turn's policy", async () => {
  const { service, run, settle } = worker();
  const first = await run({ sandbox: "danger-full-access" });
  settle(first.turnId, "done");
  const client = await service.app();
  vi.spyOn(client, "thread_resume").mockResolvedValueOnce({ thread: { id: "thread" }, sandbox: { type: "readOnly" } });
  const turns = vi.spyOn(client, "turn_start");
  expect(await run({ message: "resume", operation_type: "send_message", chat_id: "thread", sandbox: "danger-full-access" }))
    .toMatchObject({
      status: "failed", runtimePolicy: { appliedSandbox: "read-only", appliedSource: "thread/resume" },
      reconciliationState: { trustedTerminal: true, preTurnRejection: { code: "CODEX_PERMISSION_DENIED", field: "sandbox" } },
    });
  expect(turns).not.toHaveBeenCalled();
});

it("checks the fork receipt before reporting completion or resuming for an initial turn", async () => {
  const { service, run, project } = worker();
  const client = await service.app();
  const fork = vi.spyOn(client, "thread_fork"), resume = vi.spyOn(client, "thread_resume"), turns = vi.spyOn(client, "turn_start");
  const args = { operation_type: "fork_thread", source_thread_id: "source", cwd: project, sandbox: "danger-full-access" };
  expect(await run({ ...args, message: null })).toMatchObject({
    status: "completed", runtimePolicy: { appliedSandbox: "danger-full-access", appliedSource: "thread/fork" },
  });
  fork.mockResolvedValueOnce({ thread: { id: "branch2" }, sandbox: { type: "readOnly" } });
  expect(await run(args)).toMatchObject({
    status: "failed", runtimePolicy: { appliedSandbox: "read-only", appliedSource: "thread/fork" },
  });
  expect(resume).not.toHaveBeenCalled();
  expect(turns).not.toHaveBeenCalled();
});

it("acknowledges direct start, rejects busy send, and executes a plan on a known thread", async () => {
  const { service, project_id, operations, settle } = worker();
  const client = await service.app();
  const turns = vi.spyOn(client, "turn_start");
  const started = await operations.writes.codex_start_chat({ project_id, message: "plan", first_message_timeout_seconds: 60 });
  expect(started).toMatchObject({
    accepted: true, threadId: "thread", status: "running", pollRecommended: true,
    first_message: null, first_message_observed: false, first_message_timed_out: false,
  });
  await expect(operations.writes.codex_send_message({ chat_id: "thread", message: "another message" })).rejects.toMatchObject({ code: "CODEX_BUSY" });
  settle(started.turnId, "plan text");
  const accepted = await operations.writes.codex_execute_plan({ chat_id: "thread" });
  expect(accepted).toMatchObject({ accepted: true, threadId: "thread", planExecution: true });
  expect(turns).toHaveBeenCalledTimes(2);
  expect(turns.mock.calls[1][0]).toMatchObject({ input_items: [{ type: "text", text: "Implement the plan." }] });
});

it("a steer is durable and follows the existing turn without creating a second one", async () => {
  const { service, run, submit, operations, status, storage } = worker();
  const client = await service.app();
  const turns = vi.spyOn(client, "turn_start"), steer = vi.spyOn(client, "turn_steer");
  const first = await run();
  const args = {
    operation_type: "steer_turn", thread_id: first.threadId, expected_turn_id: first.turnId,
    message: "applied", client_request_id: "steer-key",
  };
  expect(() => submit({ ...args, expected_turn_id: "missing" })).toThrow(/not found/);
  expect(() => submit({ ...args, thread_id: "other" })).toThrow(/does not belong/);
  const { operationId } = submit(args);
  expect(status(operationId)).toMatchObject({ status: "queued", steerState: { accepted: false } });
  await operations.run_operation(operationId);
  await vi.waitFor(() => expect(status(operationId)).toMatchObject({
    turnId: first.turnId, status: "completed", finalReport: { text: "applied" },
    steerState: { accepted: true, clientUserMessageId: "mcp-steer:" + operationId,
      dispatchingAt: expect.any(String), sentAt: expect.any(String), acknowledgedAt: expect.any(String), rejectedAt: null },
  }));
  expect(submit(args)).toMatchObject({ operationId, idempotent: true });
  expect(() => submit({ ...args, client_request_id: "late" })).toThrow(/not active/);
  expect(storage.get_prompt_submission_by_operation(operationId)).toBeNull();
  expect(turns).toHaveBeenCalledTimes(1);
  expect(steer).toHaveBeenCalledTimes(1);
});

it("does not deliver a queued steer to a replacement process even when it reuses the thread and turn IDs", async () => {
  const { service, run, submit, operations, status, storage } = worker();
  const first = await run();
  const { operationId } = submit({
    operation_type: "steer_turn", thread_id: first.threadId, expected_turn_id: first.turnId, message: "private correction",
  });
  const client = await service.app();
  const dispatch = vi.spyOn(client, "turn_steer");
  storage.run("UPDATE tracked_turns SET process_generation = process_generation + 1 WHERE turn_id = ?", [first.turnId]);
  await operations.run_operation(operationId);
  expect(status(operationId)).toMatchObject({
    status: "failed", steerState: { accepted: false, dispatchingAt: null, sentAt: null, acknowledgedAt: null },
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it("binds a message-free fork to its original grant, and never repeats the fork on resume", async () => {
  const { service, config, project, root, storage, operations } = worker();
  const other = join(root, "other");
  mkdirSync(other);
  config.bind_projects({ own: project, other });
  const client = await service.app();
  client.tracker.register_turn({ thread_id: "source", turn_id: "original", project_id: "own", project_path: project, status: "completed" });
  const fork = vi.spyOn(client, "thread_fork").mockResolvedValue({ thread: { id: "branch" }, cwd: project });
  const resume = vi.spyOn(client, "thread_resume"), turns = vi.spyOn(client, "turn_start");
  const args = { operation_type: "fork_thread", source_thread_id: "source", client_request_id: "fork" };
  const { operationId } = operations.codex_submit_task(args);
  await operations.run_operation(operationId);
  expect(operations.codex_get_operation_status({ operation_id: operationId })).toMatchObject({
    operationType: "fork_thread", status: "completed", nextRecommendedAction: "read_forked_thread", threadId: "branch", turnId: null,
    dedupState: { state: "not_recorded" }, forkState: { accepted: true, sourceThreadId: "source", hasInitialMessage: false },
  });
  expect(operations.codex_submit_task(args)).toMatchObject({ operationId, idempotent: true });
  expect(storage.get_prompt_submission_by_operation(operationId)).toBeNull();
  expect(turns).not.toHaveBeenCalled();
  const send = { operation_type: "send_message", chat_id: "branch", message: "first message" };
  expect(() => operations.codex_submit_task({ ...send, project_id: "other" })).toThrow();
  const next = operations.codex_submit_task(send);
  await operations.run_operation(next.operationId);
  expect(fork).toHaveBeenCalledTimes(1);
  expect(resume.mock.calls[0].slice(0, 2)).toEqual(["branch", project]);
  expect(turns.mock.calls[0][0]).toMatchObject({ thread_id: "branch", project_id: "own", project_path: project });
});

it("persists a fork marker before RPC and never replays an ambiguous outcome", async () => {
  const { service, project, run, storage, submit, operations, status } = worker();
  const client = await service.app();
  const args = { operation_type: "fork_thread", source_thread_id: "source", cwd: project, message: "first message" };
  let attempted = false;
  const fork = vi.spyOn(client, "thread_fork").mockImplementationOnce(async () => {
    attempted = !!operation_request_from_row(storage.list_operations()[0])._fork_start_attempted;
    throw new Error("timed out");
  });
  const result = await run(args);
  expect(attempted).toBe(true);
  expect(result).toMatchObject({
    status: "unknown_after_app_server_exit", pollRecommended: false, forkState: { ambiguous: true, startAttempted: true, accepted: false },
  });
  await operations.run_operation(result.operationId);
  const restarted = submit(args);
  const request = operation_request_from_row(storage.get_operation(restarted.operationId)!);
  storage.update_operation(restarted.operationId, { status: "starting_thread", request_json: JSON.stringify({ ...request, _fork_start_attempted: true }) });
  await operations.run_operation(restarted.operationId);
  expect(status(restarted.operationId)).toMatchObject({ status: "unknown_after_app_server_exit", forkState: { ambiguous: true } });
  expect(fork).toHaveBeenCalledTimes(1);
});

it("resumes created forks and starts without duplicating thread creation or accepted prompts", async () => {
  const { submit, project, service, storage, operations, status } = worker();
  const client = await service.app();
  const start = vi.spyOn(client, "thread_start"), fork = vi.spyOn(client, "thread_fork");
  const resume = vi.spyOn(client, "thread_resume"), turns = vi.spyOn(client, "turn_start");
  for (const [thread_id, options] of [
    ["started", {}],
    ["forked", { operation_type: "fork_thread", source_thread_id: "source", cwd: project }],
    ["empty", { operation_type: "fork_thread", source_thread_id: "source", cwd: project, message: null }],
  ] as const) {
    const id = submit(options).operationId;
    storage.update_operation(id, { status: "starting_turn", chat_id: thread_id, thread_id });
    await operations.run_operation(id);
    const result = status(id);
    if (thread_id === "empty") expect(result).toMatchObject({ threadId: thread_id, status: "completed", turnId: null });
    else {
      expect(result).toMatchObject({ threadId: thread_id, status: "running", turnId: expect.any(String) });
      storage.update_operation(id, { status: "starting_turn" });
      await operations.run_operation(id);
      expect(status(id)).toMatchObject({ status: "running", turnId: result.turnId });
    }
  }
  expect(fork).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(resume).toHaveBeenCalledTimes(2);
  expect(turns).toHaveBeenCalledTimes(2);
});

it("uses a single lease across two competing workers even on the final attempt", async () => {
  const { service, config, storage, submit, operations } = worker();
  const other = new ToolService(config);
  try {
    const { operationId } = submit();
    storage.update_operation(operationId, { attempt_count: 2 });
    const start = vi.spyOn(await service.app(), "thread_start");
    const launch = vi.spyOn(other, "app");
    await Promise.all([operations.run_operation(operationId), other.operations.run_operation(operationId)]);
    expect(storage.get_operation(operationId)).toMatchObject({
      status: "running", thread_id: "thread", turn_id: expect.any(String), attempt_count: 3, lease_owner: null, last_error: null,
    });
    expect(storage.get_operation_scheduling(operationId)).toMatchObject({ worker_id: service.worker_owner, queue_status: "running" });
    expect(start).toHaveBeenCalledTimes(1);
    expect(launch).not.toHaveBeenCalled();
  } finally { await other.close(); }
});

it("respects configuration, retry delay, active lease and max attempts before a dispatch", async () => {
  const { service, submit, storage, operations, status } = worker();
  const id = submit().operationId;
  storage.update_operation(id, { submitter_config_fingerprint: "foreign" });
  const foreign = storage.get_operation(id);
  await operations.run_operation(id);
  expect(status(id)).toMatchObject({ configRecoveryState: { state: "mismatch" }, nextRecommendedAction: "inspect_diagnostics", pollRecommended: false });
  expect(storage.get_operation(id)).toEqual(foreign);
  storage.update_operation(id, { submitter_config_fingerprint: service.config_fingerprint, next_attempt_at: future_iso(60) });
  await operations.run_operation(id);
  expect(storage.get_operation(id)?.attempt_count).toBe(0);
  storage.update_operation(id, { lease_owner: "other", lease_expires_at: future_iso(60), next_attempt_at: null, attempt_count: 3 });
  await operations.run_operation(id);
  expect(storage.get_operation(id)?.status).toBe("queued");
  storage.update_operation(id, { lease_expires_at: future_iso(-60) });
  await operations.run_operation(id);
  expect(storage.get_operation(id)?.status).toBe("failed");
  expect(service.app_server).toBeNull();
});

it("backs off after pre-acceptance failures, resumes created threads and eventually exhausts retries", async () => {
  const { service, storage, submit, operations } = worker();
  const id = submit().operationId;
  const client = await service.app();
  const start = vi.spyOn(client, "thread_start"), resume = vi.spyOn(client, "thread_resume");
  const turn = vi.spyOn(client, "turn_start").mockRejectedValue(new Error("synthetic failure"));
  for (let attempt = 1; attempt <= 3; attempt++) {
    await operations.run_operation(id);
    const row = storage.get_operation(id)!;
    const status = attempt < 3 ? "queued" : "failed";
    expect(row).toMatchObject({ status, last_error: "synthetic failure", attempt_count: attempt, lease_owner: null, thread_id: "thread" });
    expect(storage.get_prompt_submission_by_operation(id)?.status).toBe(status);
    if (attempt < 3) {
      expect(Date.parse(row.next_attempt_at)).toBeGreaterThan(Date.now());
      expect(storage.get_operation_scheduling(id)?.queued_reason).toBe("retry_after_worker_error");
      await operations.run_operation(id);
      expect(turn).toHaveBeenCalledTimes(attempt);
      storage.update_operation(id, { next_attempt_at: null });
    }
  }
  expect(start).toHaveBeenCalledTimes(1);
  expect(resume).toHaveBeenCalledTimes(2);
  expect(turn).toHaveBeenCalledTimes(3);
});

it("cancels queued in-process work without sending a prompt", async () => {
  const { service, storage, submit, operations } = worker();
  const id = submit().operationId;
  operations.schedule_recoverable_operations();
  const task = service.operation_tasks.get(id)!;
  task.controller.abort();
  await task.promise;
  expect(storage.get_operation(id)).toMatchObject({ status: "queued", attempt_count: 0, lease_owner: null });
  expect(service.operation_tasks.size).toBe(0);
  expect(service.app_server).toBeNull();
});

it("blocks a stale worker target both at lease time and after runtime setup", async () => {
  const { service, storage, project, config, operations } = worker();
  config.bind_projects({ own: project });
  const start = (message: string) => operations.codex_submit_task({ project_id: "own", operation_type: "start_chat", message });
  const first = start("first");
  config.bind_projects({});
  await operations.run_operation(first.operationId);
  expect(service.app_server).toBeNull();
  expect(storage.get_operation(first.operationId)).toMatchObject({ status: "failed", turn_id: null });
  config.bind_projects({ own: project });
  const second = start("second");
  const client = await service.app();
  vi.spyOn(client, "thread_start").mockImplementationOnce(async () => {
    config.bind_projects({});
    return { threadId: "new" };
  });
  const turn = vi.spyOn(client, "turn_start");
  await operations.run_operation(second.operationId);
  expect(turn).not.toHaveBeenCalled();
  expect(storage.get_operation(second.operationId)).toMatchObject({ thread_id: "new", turn_id: null });
});

it.each([{ timeout_seconds: 0 }, { first_message_max_chars: 499 }])("validates direct turn bounds before recording a prompt: %j", async args => {
  const { project_id, operations, storage } = worker();
  const submit = vi.spyOn(operations.prompts, "prepare_prompt_submission");
  await expect(operations.writes.codex_start_chat({ project_id, message: "plan", ...args })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(submit).not.toHaveBeenCalled();
  expect(storage.list_operations()).toEqual([]);
});

it("does not strand the direct prompt guard if startup fails before creating a thread", async () => {
  const { service, operations, project_id, storage } = worker();
  const request = { project_id, message: "direct retry" };
  vi.spyOn(service, "app").mockRejectedValueOnce(new Error("app not ready"));
  await expect(operations.writes.codex_start_chat(request)).rejects.toThrow("app not ready");
  expect(storage.list_prompt_submissions()).toMatchObject([{ status: "failed", turn_id: null }]);
  expect(await operations.writes.codex_start_chat(request)).toMatchObject({ accepted: true, threadId: "thread" });
});

it("dispatches a fresh fork with an initial turn once even across competing workers", async () => {
  const { service, config, project, submit, operations, status } = worker();
  const other = new ToolService(config);
  try {
    const client = await service.app();
    const fork = vi.spyOn(client, "thread_fork").mockResolvedValue({ thread: { id: "branch" }, cwd: project });
    const turns = vi.spyOn(client, "turn_start");
    const { operationId } = submit({ operation_type: "fork_thread", source_thread_id: "original", cwd: project });
    await Promise.all([operations.run_operation(operationId), other.operations.run_operation(operationId)]);
    const result = status(operationId);
    expect(result).toMatchObject({
      threadId: "branch", status: "running", forkState: { accepted: true, hasInitialMessage: true,
        forkedThreadId: "branch", sourceThreadId: "original", turnId: result.turnId },
    });
    expect(fork).toHaveBeenCalledTimes(1);
    expect(turns).toHaveBeenCalledTimes(1);
    expect(turns.mock.calls[0][0]).toMatchObject({ thread_id: "branch", input_items: [{ type: "text", text: "fixture work" }] });
    expect(other.app_server).toBeNull();
  } finally { await other.close(); }
});

it("does not dispatch a continuation whose thread was reassigned after queueing", async () => {
  const { service, operations, config, project, root, storage } = worker();
  const other = join(root, "other");
  mkdirSync(other);
  config.bind_projects({ own: project, other });
  const row = { turn_id: "t", thread_id: "thread", chat_id: "thread", project_id: "own",
    project_path: project, status: "completed", started_at: future_iso(-20), updated_at: future_iso(-10) };
  storage.upsert_tracked_turn(row);
  const { operationId } = operations.codex_submit_task({ operation_type: "send_message", chat_id: "thread", message: "continue" });
  storage.upsert_tracked_turn({ ...row, project_id: "other", project_path: other, turn_id: "t2", updated_at: future_iso(1) });
  await operations.run_operation(operationId);
  expect(storage.get_operation(operationId)).toMatchObject({ status: "failed", turn_id: null });
  expect(service.app_server).toBeNull();
});

it("preserves the approved request ID through leased execution and replay", async () => {
  const { service, project, config, operations, storage } = worker();
  config.bind_projects({ own: project });
  const plan = await service.workflows.codex_start_plan_workflow({ project_id: "own", message: "plan it" });
  await operations.run_operation(plan.planOperationId);
  const workflow_id = plan.workflowId;
  const turnId = storage.get_workflow(workflow_id)!.plan_turn_id;
  service.app_server!.tracker.record_event({ method: "turn/completed", params: {
    threadId: "thread", turnId, turn: { id: turnId, status: "completed", items: [
      { type: "plan", id: "artifact", text: "Implement and test the requested change." },
    ] },
  } });
  const approved = service.workflows.codex_approve_plan({ workflow_id, client_request_id: "approval-1" });
  const execution_operation_id = approved.executionOperationId;
  await operations.run_operation(execution_operation_id);
  const dispatched = storage.get_operation(execution_operation_id)!;
  expect(dispatched, dispatched.last_error).toMatchObject({ status: "running" });
  expect(storage.get_workflow(workflow_id)).toMatchObject({
    execution_client_request_id: "approval-1", execution_operation_id, execution_turn_id: expect.any(String),
  });
  expect(service.workflows.codex_approve_plan({ workflow_id, client_request_id: "approval-2" })).toMatchObject({
    idempotent: true, executionOperationId: execution_operation_id, executionClientRequestId: "approval-1",
  });
});

it("recovers only a bound review source acknowledged by the queued operation and workflow together", async () => {
  const { service, project, config, operations, storage } = worker();
  config.bind_projects({ own: project });
  const app = await service.app();
  const { reviewOperationId: id, workflowId } = service.reviews.codex_start_review_workflow({
    project_id: "own", target_type: "uncommitted_changes",
  });
  const source = vi.spyOn(app, "thread_start").mockImplementationOnce(async () => {
    service.operation_tasks.get(id)!.controller.abort();
    return { thread: { id: "acknowledged-source" } };
  });
  const review = vi.spyOn(app, "review_start");
  operations.schedule_recoverable_operations();
  await service.operation_tasks.get(id)!.promise;
  const row = storage.get_operation(id)!;
  expect(row).toMatchObject({ chat_id: "acknowledged-source", status: "queued", turn_id: null });
  expect(review).not.toHaveBeenCalled();
  const payload = operation_request_from_row(row);
  storage.update_workflow(workflowId, { review_source_thread_id: "unrelated" });
  expect(() => operations.targets.check_bound_dispatch(row, payload)).toThrow();
  storage.update_workflow(workflowId, { review_source_thread_id: row.chat_id });
  await operations.run_operation(id);
  expect(review).toHaveBeenCalledTimes(1);
  expect(source).toHaveBeenCalledTimes(1);
  expect(storage.get_operation(id)).toMatchObject({ turn_id: "review", status: "running" });
});
