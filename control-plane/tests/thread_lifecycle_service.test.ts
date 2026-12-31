import { expect, it, vi } from "vitest";
import { now_iso, type Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { COMMAND_APPROVAL_METHOD } from "../src/pending_interactions.js";
import { ToolService } from "../src/tools.js";
import { TurnTracker } from "../src/turn_tracker.js";
import { service_fixture } from "./service_fixture.js";
import { lifecycle_actions } from "./storage_fixture.js";

function fixture(status = "completed") {
  const fixture = service_fixture({ execution_mode: "worker" });
  new TurnTracker(fixture.storage).register_turn({
    turn_id: "turn", thread_id: "thread", project_path: fixture.project, project_id: fixture.project_id, status,
  });
  return fixture;
}

function operation(fields: Payload = {}) {
  const now = now_iso();
  return { operation_id: "op", operation_type: "start_chat", status: "running", phase: "running",
    created_at: now, updated_at: now, request_json: "{}", thread_id: "thread", turn_id: "turn", ...fields };
}

it("routes a pending reply only to the live process and records the answer", async () => {
  const { service, project, storage } = fixture();
  const args = { interaction_id: "missing", decision: "decline" };
  expect(await service.call("codex_answer_pending_interaction", args)).toMatchObject({
    error: { code: "CODEX_PENDING_INTERACTION_UNAVAILABLE" },
  });
  const client = await service.app();
  const start = await client.turn_start({
    thread_id: "thread", cwd: project, input_items: [{ type: "text", text: "approve" }], effort: "high", summary: "auto",
    approval_policy: null, sandbox_policy: null, model: null,
  });
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  storage.create_operation(operation({ turn_id: start.turn.id }));
  const pending = await service.call("codex_list_pending_interactions", { operation_id: "op" });
  expect(pending).toMatchObject({
    operationId: "op", threadId: "thread", turnId: start.turn.id, returnedCount: 1, returned_count: 1,
  });
  const interaction_id = pending.interactions[0].interactionId;
  expect(await service.call("codex_answer_pending_interaction", { ...args, interaction_id }))
    .toMatchObject({ answered: true, interaction: { status: "answered" } });
  expect((await service.call("codex_list_pending_interactions", {})).returnedCount).toBe(0);
  expect((await service.call("codex_list_pending_interactions", { status: "answered" })).returnedCount).toBe(1);
  expect((await service.call("codex_answer_pending_interaction", { ...args, interaction_id })).error.code)
    .toBe("CODEX_PENDING_INTERACTION_UNAVAILABLE");
});

it("prefers exact turn requests, deduplicates, and includes earlier workflow requests", async () => {
  const { service, storage } = fixture();
  const client = await service.app();
  const create = (turnId: string) => client.interactions.create({
    app_server_request_id: turnId, method: COMMAND_APPROVAL_METHOD, process_generation: client.process_generation,
    params: { threadId: "thread", turnId }, timeout_seconds: 30,
  });
  const exact = create("turn");
  const previous = create("previous");
  storage.create_workflow({
    workflow_id: "wf", thread_id: "thread", phase: "planning", status: "running",
    project_id: "p", created_at: now_iso(), updated_at: now_iso(), plan_turn_id: "turn",
  });
  expect(service.lifecycle.pending_interactions_for_context({ turn_id: "turn", thread_id: "thread" })
    .map(item => item.interactionId)).toEqual([exact.interactionId, previous.interactionId]);
  expect(await service.call("codex_list_pending_interactions", { workflow_id: "wf" }))
    .toMatchObject({ returnedCount: 2, turnId: null });
  expect(await service.call("codex_list_pending_interactions", { workflow_id: "wf", turn_id: "turn" }))
    .toMatchObject({ returnedCount: 1, turnId: "turn" });
  expect(await service.call("codex_list_pending_interactions", { operation_id: "no" }))
    .toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  expect(await service.call("codex_list_pending_interactions", { workflow_id: "no" }))
    .toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
});

it("cancels a queued Pi operation only before lease acquisition and rejects mismatched targets", async () => {
  const { service, storage } = fixture();
  storage.create_operation(operation({ status: "queued", request_json: '{"runner":"pi_rpc"}' }));
  expect(await service.call("codex_interrupt_turn", { operation_id: "op", turn_id: "other" }))
    .toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  expect(await service.call("codex_interrupt_turn", { operation_id: "op" }))
    .toMatchObject({ ok: true, interrupted: true, status: "interrupted" });
  expect(storage.get_operation("op")).toMatchObject({ status: "interrupted" });
  storage.create_operation(operation({ operation_id: "leased", status: "queued", lease_owner: "peer", request_json: '{"runner":"pi_rpc"}' }));
  expect(await service.call("codex_interrupt_turn", { operation_id: "leased" }))
    .toMatchObject({ error: { code: "CODEX_SEND_FAILED" } });
  expect(storage.get_operation("leased")?.status).toBe("queued");
  expect(service.app_server).toBeNull();
});

it("requires confirmation from the live Pi executor when a lease is held", async () => {
  const { service, storage } = service_fixture({ execution_mode: "worker", pi_binary_path: "unused" });
  const cancel = vi.spyOn(storage, "cancel_queued_operation");
  const interrupt = vi.spyOn(service.pi_runner!, "interrupt");
  for (const status of ["queued", "running"]) {
    const operation_id = "op-" + status;
    storage.create_operation(operation({ operation_id, status, lease_owner: "worker", request_json: '{"runner":"pi_rpc"}' }));
    const executor = Promise.withResolvers<void>();
    interrupt.mockImplementationOnce(id => {
      storage.update_operation(id, { status: "interrupted" });
      executor.resolve();
      return true;
    });
    service.operation_tasks.set(operation_id, { controller: new AbortController(), promise: executor.promise });
    expect(await service.call("codex_interrupt_turn", { operation_id })).toMatchObject({ status: "interrupted" });
    expect(interrupt).toHaveBeenCalledWith(operation_id, expect.objectContaining({ before_send: expect.any(Function) }));
  }
  expect(cancel).toHaveBeenCalledOnce();
});

it("interrupts the active turn through operation and workflow context and persists the evidence", async () => {
  const { service, storage } = fixture("running");
  (await service.app()).tracker.register_turn({ thread_id: "thread", turn_id: "turn" });
  storage.create_workflow({
    workflow_id: "wf", thread_id: "thread", phase: "planning", status: "running", project_id: "p",
    created_at: now_iso(), updated_at: now_iso(), current_operation_id: "op", plan_turn_id: "old",
  });
  storage.create_operation(operation({ workflow_id: "wf" }));
  const result = await service.call("codex_interrupt_turn", { workflow_id: "wf" });
  expect(result).toMatchObject({
    ok: true, interrupted: true, thread_id: "thread", turn_id: "turn", status: "interrupted",
    turnStatus: { completionObserved: true },
  });
  expect(result.postRepairGuidance).toBeDefined();
  expect(result.interruptedTarget).toEqual({
    source: "workflow+active_turn", operationId: "op", workflowId: "wf", threadId: "thread", turnId: "turn",
  });
  expect(storage.get_operation("op")?.status).toBe("interrupted");
  expect(storage.get_workflow("wf")?.status).toBe("interrupted");
  expect(storage.get_tracked_turn("turn")?.status).toBe("interrupted");
});

it("rejects missing, active and pending threads before performing a lifecycle write", async () => {
  const { service, storage } = fixture("running");
  expect((await service.call("codex_archive_thread", { thread_id: "unknown" })).error.code).toBe("CODEX_THREAD_NOT_FOUND");
  expect((await service.call("codex_archive_thread", { thread_id: "thread" })).error.code).toBe("CODEX_BUSY");
  expect(service.app_server).toBeNull();
  const client = await service.app();
  client.tracker.register_turn({ thread_id: "thread", turn_id: "turn" });
  client.tracker.record_event({ method: "turn/interrupted", params: { threadId: "thread", turnId: "turn" } });
  client.interactions.create({
    app_server_request_id: 1, method: COMMAND_APPROVAL_METHOD, process_generation: client.process_generation,
    params: { threadId: "thread", turnId: "turn" }, timeout_seconds: 10,
  });
  expect((await service.call("codex_start_thread_compaction", { thread_id: "thread" })).error.code).toBe("CODEX_BUSY");
  expect(lifecycle_actions(storage)).toEqual([]);
});

it("does not override recorded thread ownership through the lifecycle fallback", async () => {
  const { service, project, storage } = fixture();
  storage.upsert_hook_thread({ thread_id: "hook", project_path: project });
  for (const thread_id of ["thread", "hook"]) {
    const response = await service.call("codex_archive_thread", { thread_id, project_id: "other" });
    expect(response.error.code).toBe("CODEX_THREAD_NOT_FOUND");
  }
  expect(lifecycle_actions(storage)).toEqual([]);
  expect(service.app_server).toBeNull();
});

it("archives, unarchives and audits a managed thread with a catalog refresh", async () => {
  const { service, storage, project_id } = fixture();
  const refresh = vi.spyOn(service.catalog, "refresh");
  for (const action of ["archive", "unarchive"]) {
    const result = await service.call("codex_" + action + "_thread", { thread_id: "thread", project_id, timeout_seconds: 7 });
    expect(result).toMatchObject({
      actionType: action, status: "completed", pollRecommended: false, threadState: { archived: action === "archive" },
      appServerResult: { method: "thread/" + action },
    });
  }
  expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(lifecycle_actions(storage).map(row => row.status)).toEqual(["completed", "completed"]);
});

it("retains the completed archive receipt if optional catalog refresh fails unexpectedly", async () => {
  const { service, storage } = fixture();
  const client = await service.app();
  vi.spyOn(client, "thread_archive").mockImplementationOnce(async () => {
    vi.spyOn(service.catalog, "refresh").mockImplementation(() => { throw new TypeError("broken projection"); });
    return { method: "thread/archive" };
  });
  await expect(service.lifecycle.codex_archive_thread({ thread_id: "thread" })).rejects.toThrow("broken projection");
  expect(lifecycle_actions(storage)).toMatchObject([{ status: "completed", thread_id: "thread" }]);
});

it("supports operation-only fork threads and masks raw paths in the returned result", async () => {
  const { service, storage, project_id, project } = fixture();
  storage.create_operation(operation({ status: "completed", operation_type: "fork_thread", thread_id: "fork", turn_id: null,
    cwd: project, project_id, chat_id: "fork" }));
  const client = await service.app();
  vi.spyOn(client, "thread_archive").mockResolvedValue({ nested: [{ sessionPath: "/private/session" }] });
  const result = await service.call("codex_archive_thread", { thread_id: "fork", project_id });
  expect(result).toMatchObject({
    status: "completed", threadState: { source: "operation" }, appServerResult: { nested: [{ sessionPath: "[redacted-path]" }] },
  });
});

it("stores lifecycle failures without retaining credentials", async () => {
  const { service, storage } = fixture();
  const client = await service.app();
  vi.spyOn(client, "thread_archive").mockRejectedValue(new Error("failure: sk-" + "test-secret-000000"));
  expect((await service.call("codex_archive_thread", { thread_id: "thread" })).error.code).toBe("CODEX_SEND_FAILED");
  const [row] = lifecycle_actions(storage);
  expect(row.status).toBe("failed");
  expect(row.last_error).not.toContain("test-secret");
});

it.each(["thread/compacted", "item/completed", "turn/completed"])("reconciles compaction from %s evidence", async method => {
  const { service, storage, project } = fixture();
  const client = await service.app();
  const resume = vi.spyOn(client, "thread_resume");
  const result = await service.call("codex_start_thread_compaction", { thread_id: "thread" });
  const args = { action_id: result.actionId, include_events: true };
  expect(result).toMatchObject({ status: "running", pollRecommended: true, nextRecommendedAction: "poll_thread_compaction" });
  expect(resume).toHaveBeenCalledWith("thread", project, 30);
  const event = (method: string, extra: Payload) => storage.record_app_server_event("inbound", {
    method, params: { threadId: "thread", turnId: "result", ...extra },
  }, now_iso(), { process_generation: client.process_generation });
  event("item/completed", { item: { type: "agentMessage", text: "unrelated" } });
  expect(await service.call("codex_get_thread_compaction_status", args)).toMatchObject({ status: "running" });
  event(method, { item: { type: "contextCompaction" } });
  const partial = method === "item/completed";
  if (partial) event("hook/completed", { message: "PostCompact hook failed" });
  const finished = await service.call("codex_get_thread_compaction_status", args);
  expect(finished).toMatchObject({
    status: partial ? "partial_success" : "completed", targetTurnId: "result", pollRecommended: false,
    nextRecommendedAction: partial ? "inspect_hook_diagnostics" : "read_thread_status",
  });
  expect(finished.events.length).toBeGreaterThan(0);
  for (const event of finished.events) expect(event.payload).toBeNull();
});

it("does not use a replacement process's completion or hook for an older compaction", async () => {
  const { service, storage, config } = fixture();
  const action = await service.call("codex_start_thread_compaction", { thread_id: "thread" });
  const args = { action_id: action.actionId, include_events: true };
  const client = service.app_server!;
  const owner = client.process_generation;
  await client.stop();
  await service.app();
  expect(client.process_generation).not.toBe(owner);
  const event = (process_generation: number, method: string, extra: Payload = {}) => storage.record_app_server_event("inbound", {
    method, params: { threadId: "thread", turnId: "compact", ...extra },
  }, now_iso(), { process_generation });
  event(client.process_generation, "thread/compacted");
  event(client.process_generation, "hook/completed", { message: "PostCompact hook failed" });
  const reader = new ToolService(new ServerConfig({ ...config, execution_mode: "client" }));
  try {
    for (const poller of [service, reader]) {
      const pending = await poller.call("codex_get_thread_compaction_status", args);
      expect(pending).toMatchObject({ status: "running", observedEventId: null, pollRecommended: true });
      for (const row of pending.events) expect(row.processGeneration).toBe(owner);
    }
    event(owner, "thread/compacted");
    const result = await reader.call("codex_get_thread_compaction_status", args);
    expect(result).toMatchObject({ status: "completed", targetTurnId: "compact" });
    expect(result.events).toContainEqual(expect.objectContaining({ id: result.observedEventId, processGeneration: owner }));
  } finally {
    await reader.close();
  }
});

it("does not treat a missing legacy compaction generation as a wildcard", async () => {
  const { service, storage, project_id } = fixture();
  const created_at = now_iso();
  storage.create_thread_lifecycle_action({
    action_id: "legacy", action_type: "compact", thread_id: "thread", project_id, status: "running",
    created_at, updated_at: created_at, request_json: "{}",
  });
  storage.record_app_server_event("inbound", { method: "thread/compacted", params: { threadId: "thread" } },
    now_iso(), { process_generation: 1 });
  expect(await service.call("codex_get_thread_compaction_status", { action_id: "legacy", include_events: true }))
    .toMatchObject({ status: "running", events: [], observedEventId: null });
});

it("does not report completion if the app server exits without evidence", async () => {
  const { service, config } = fixture();
  const result = await service.call("codex_start_thread_compaction", { thread_id: "thread" });
  // A polling client has no owned app server and may have no fresh heartbeat.
  const reader = new ToolService(new ServerConfig({ ...config, execution_mode: "client" }));
  try {
    expect(await reader.call("codex_get_thread_compaction_status", { action_id: result.actionId }))
      .toMatchObject({ status: "running", pollRecommended: true });
  } finally {
    await reader.close();
  }
  const unavailable = vi.spyOn(service.app_server!, "running", "get").mockReturnValue(false);
  expect(await service.call("codex_get_thread_compaction_status", { action_id: result.actionId }))
    .toMatchObject({ status: "running", pollRecommended: true });
  unavailable.mockRestore();
  await service.app_server!.stop();
  expect(await service.call("codex_get_thread_compaction_status", { action_id: result.actionId }))
    .toMatchObject({ status: "unknown_after_app_server_exit", pollRecommended: false, nextRecommendedAction: "inspect_diagnostics" });
});
