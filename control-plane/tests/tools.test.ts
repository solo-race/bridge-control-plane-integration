import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { now_iso } from "../src/common.js";
import { state_busy } from "../src/errors.js";
import { service_fixture } from "./service_fixture.js";

it("does not let unlisted methods or internal markers control the server", async () => {
  const { service } = service_fixture({ execution_mode: "client" });
  for (const name of ["__proto__", "constructor", "app", "codex_start_chat"]) {
    const response = await service.call(name, { _worker_internal_call: true });
    expect(response.error.code).toBe("INVALID_ARGUMENT");
  }
  expect(service.app_server).toBeNull();
  expect(service.storage.list_operations()).toEqual([]);
});

it("provides a passive contract and redacts errors without running queued work", async () => {
  const { service, project } = service_fixture();
  const result = await service.call("codex_get_agent_contract");
  expect(result).toMatchObject({ ok: true, statusContract: { passiveRead: true, mayStartTurn: false } });
  const error = await service.call("unknown:" + project);
  expect(error.error.code).toBe("INVALID_ARGUMENT");
  expect(JSON.stringify(error)).not.toContain(project);
  expect(service.app_server).toBeNull();
});

it("delegates control actions from client mode without creating an app server", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  expect(service.startup_recovery.skipped).toBe(true);
  const args = { thread_id: "thread", turn_id: "turn" };
  const command = await service.call("codex_interrupt_turn", args);
  expect(command).toMatchObject({ status: "queued", executionMode: "client", pollRecommended: true });
  expect(JSON.parse(storage.get_worker_command(command.commandId)!.request_json))
    .toEqual({ toolName: "codex_interrupt_turn", arguments: args });
  expect(service.app_server).toBeNull();
});

it("maps a blocked command insert to SQLite Busy without implying delivery or confusing business conflicts", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const args = { thread_id: "thread", turn_id: "turn" };
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    const result = await service.call("codex_interrupt_turn", args);
    expect(result.error).toMatchObject({
      code: "CODEX_STATE_BUSY", retryable: true, details: {
        category: "sqlite_busy", lockWaitMs: expect.any(Number), retryCount: expect.any(Number),
      },
    });
    expect(result.error.details.submissionState).toBeUndefined();
    expect(result.agentGuidance).toBeUndefined();
    expect(storage.list_worker_commands()).toEqual([]);
  } finally {
    writer.close();
  }
  expect(await service.call("codex_interrupt_turn", args)).toMatchObject({ status: "queued" });
  expect(storage.list_worker_commands()).toHaveLength(1);
  vi.spyOn(service.operations, "codex_get_operation_status").mockImplementationOnce(() => {
    throw state_busy("Turn changed during history recovery.");
  });
  const changed = await service.call("codex_get_operation_status", { operation_id: "changed" });
  expect(changed.error).toMatchObject({ code: "CODEX_STATE_BUSY", retryable: true });
  expect(changed.error.details.category).toBeUndefined();
  expect(changed.agentGuidance).toBeUndefined();
});

it("persists repair guards and does not count dry runs", () => {
  const { service } = service_fixture();
  const attempt = { action: "interrupt_turn", args: { turn_id: "turn" }, status: "failed", result: {} };
  expect(service.record_guidance_attempt({ ...attempt, count_attempt: false })).toMatchObject({ attemptCount: 0 });
  expect(service.record_guidance_attempt({ ...attempt, count_attempt: true })).toMatchObject({
    attemptCount: 1, allowed: false, blockedReason: "cooldown_active",
  });
});

it("keeps status surface labels and redacts prompts, secrets and paths on passive polls", async () => {
  const { service, storage, project, project_id } = service_fixture({ execution_mode: "client" });
  const { workflowId, planOperationId } = await service.workflows.codex_start_plan_workflow({
    project_id, message: "confidential plan text",
  });
  const now = now_iso();
  storage.upsert_tracked_turn({
    turn_id: "turn", thread_id: "thread", project_id, project_path: project, status: "running",
    started_at: now, updated_at: now, last_error: 'api_key="private value"',
  });
  for (const [surface, args] of [
    ["operation_status", { operation_id: planOperationId }],
    ["turn_status", { turn_id: "turn" }],
    ["workflow_status", { workflow_id: workflowId }],
  ] as const) {
    const result = await service.call("codex_get_" + surface, args);
    expect(result.statusContract).toEqual({ version: "status-v2", surface });
    expect(JSON.stringify(result)).not.toMatch(/confidential plan text|private value/);
    expect(JSON.stringify(result)).not.toContain(project);
  }
});

it("still compacts review targets and events added after a live workflow refresh", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client" });
  const review = service.reviews.codex_start_review_workflow({
    project_id, target_type: "custom", instructions: "sensitive review request",
  });
  const result = await service.call("codex_get_workflow_status", { workflow_id: review.workflowId });
  expect(result.reviewTarget.instructionsSummary).toMatchObject({ chars: 24 });
  expect(JSON.stringify(result)).not.toContain("sensitive review request");
  const { workflowId } = await service.workflows.codex_start_plan_workflow({ project_id, message: "plan" });
  storage.record_workflow_event(workflowId, {
    event_type: "test", message: "private event", details: {}, created_at: now_iso(),
  });
  const refreshed = await service.call("codex_get_workflow_status", { workflow_id: workflowId, refresh_live_goal: true });
  expect(refreshed.events).toContainEqual(expect.objectContaining({ eventType: "test", messageSummary: expect.any(Object) }));
  expect(JSON.stringify(refreshed)).not.toContain("private event");
  expect(service.app_server).toBeNull();
});

it("does not start work while polling operation status", async () => {
  const { service } = service_fixture();
  const schedule = vi.spyOn(service.operations, "schedule_recoverable_operations");
  expect(await service.call("codex_get_operation_status", { operation_id: "none" })).toMatchObject({
    error: { code: "INVALID_ARGUMENT", details: { operation_id: "none" } },
  });
  expect(schedule).not.toHaveBeenCalled();
  expect(await service.call("codex_list_projects")).toMatchObject({ returnedCount: 1 });
  expect(schedule).toHaveBeenCalledOnce();
});

it.each(["codex_send_message", "codex_execute_plan"])("delegates %s to the client queue without starting a runtime", async tool => {
  const { service, project_id, project, storage } = service_fixture({ execution_mode: "client" });
  storage.upsert_tracked_turn({
    thread_id: "thread", turn_id: "complete", project_id, project_path: project,
    status: "completed", started_at: now_iso(), updated_at: now_iso(), completed_at: now_iso(),
  });
  const result = await service.call(tool, { project_id, chat_id: "thread", message: "follow up" });
  expect(result).toMatchObject({ status: "queued", compatibilityDelegated: true });
  expect(storage.get_operation(result.operationId)?.operation_type).toBe(tool.slice("codex_".length));
  expect(service.app_server).toBeNull();
});

it("uses the durable client queue for compatibility writes and keeps repeated requests idempotent", async () => {
  const { service, project_id, storage } = service_fixture({ execution_mode: "client" });
  const args = { project_id, client_request_id: "request-id", message: "Prepare the report" };
  const first = await service.call("codex_start_chat", args);
  expect(first).toMatchObject({
    status: "queued", idempotent: false, compatibilityDelegated: true,
    operationSource: "compatibility_delegated_to_durable_queue",
  });
  expect(await service.call("codex_start_chat", args)).toMatchObject({
    idempotent: true, operationId: first.operationId, compatibilityDelegated: true,
  });
  expect(storage.list_operations()).toHaveLength(1);
  expect(service.app_server).toBeNull();
});
