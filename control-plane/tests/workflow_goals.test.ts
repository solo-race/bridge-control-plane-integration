import { expect, it, vi } from "vitest";
import { now_iso, type Payload } from "../src/common.js";
import { workflow_goal_hash } from "../src/workflow_payloads.js";
import { service_fixture } from "./service_fixture.js";

function managed(fields: Payload = {}) {
  const fixture = service_fixture();
  const { service, storage, project_id } = fixture;
  const workflow_id = "wf_1";
  const now = now_iso();
  storage.create_workflow({
    workflow_id, project_id, client_request_id: "request", thread_id: "thread", plan_turn_id: "",
    phase: "planning", status: "planning", created_at: now, updated_at: now, goal_objective: "build",
    goal_token_budget: 120, goal_managed_hash: workflow_goal_hash("build", 120), goal_sync_state: "pending_thread",
    ...fields,
  });
  return {
    ...fixture, workflow_id,
    sync: (phase = "planning") => service.workflows.sync_workflow_goal_for_status(workflow_id, { phase }),
    events: () => storage.list_workflow_events(workflow_id).map(e => e.event_type),
  };
}

const active = { goal: { threadId: "thread", objective: "build", tokenBudget: 120, status: "active" } };

it("does not start a runtime on a passive goal read or before a thread is assigned", async () => {
  const { service, workflow_id, sync, storage } = managed({ thread_id: "" });
  const passive = await service.workflows.codex_get_workflow_status_async({ workflow_id });
  expect(passive.threadGoal).toMatchObject({ syncState: "pending_thread", configured: true, liveRefreshPerformed: false });
  const refresh = await service.workflows.codex_get_workflow_status_async({ workflow_id, refresh_live_goal: true });
  expect(refresh.threadGoal).toMatchObject({ syncState: "pending_thread", liveRefreshPerformed: true });
  storage.update_workflow(workflow_id, { thread_id: "thread", goal_objective: null, goal_sync_state: "not_configured" });
  expect(await sync()).toMatchObject({ goal_sync_state: "not_configured" });
  expect(service.app_server).toBeNull();
});

it("observes an unmanaged goal on a running fixture without ever setting it", async () => {
  const { service, sync } = managed({ goal_objective: null, goal_sync_state: "not_configured" });
  const app = await service.app();
  const read = vi.spyOn(app, "thread_goal_get").mockResolvedValue(active);
  const set = vi.spyOn(app, "thread_goal_set");
  const row = (await sync())!;
  expect(service.workflows.workflow_goal_status(row)).toMatchObject({
    managed: false, configured: false, syncState: "observed", currentGoal: active.goal,
  });
  expect(read).toHaveBeenCalledWith("thread", 2);
  expect(set).not.toHaveBeenCalled();
});

it.each([
  ["clear", "cleared", "goal_cleared"], ["leave", "left", "goal_left"], ["set_complete", "complete", "goal_completed"],
])("sets once and applies completion action %s only once", async (action, state, event) => {
  const { service, sync, events } = managed({ goal_completion_action: action, goal_completion_objective: "done" });
  const app = await service.app();
  const set = vi.spyOn(app, "thread_goal_set").mockResolvedValueOnce(active).mockResolvedValue({
    goal: { ...active.goal, objective: "done", status: "complete" },
  });
  vi.spyOn(app, "thread_goal_get").mockResolvedValue(active);
  const clear = vi.spyOn(app, "thread_goal_clear"); // exercise the actual fixture for the clear call
  expect(await sync()).toMatchObject({ goal_sync_state: "active" });
  expect(await sync()).toMatchObject({ goal_sync_state: "active" });
  expect(set).toHaveBeenCalledExactlyOnceWith("thread", { objective: "build", status: "active", token_budget: 120, timeout_seconds: 5 });
  expect(await sync("completed")).toMatchObject({ goal_sync_state: state });
  const finalRow = (await sync("completed"))!;
  expect(finalRow.goal_sync_state).toBe(state);
  expect(clear).toHaveBeenCalledTimes(action === "clear" ? 1 : 0);
  expect(set).toHaveBeenCalledTimes(action === "set_complete" ? 2 : 1);
  if (action === "clear") {
    expect(finalRow.goal_cleared_at).toBeTruthy();
    expect(finalRow.goal_app_server_json).toBeNull();
  } else if (action === "set_complete") {
    expect(set).toHaveBeenLastCalledWith("thread", { objective: "done", status: "complete", token_budget: 120, timeout_seconds: 5 });
    expect(finalRow.goal_managed_hash).toBe(workflow_goal_hash("done", 120));
  }
  expect(events()).toEqual(["goal_set", event]);
});

it("observes the previous goal after an uncertain set response instead of setting twice", async () => {
  const { service, sync, events } = managed();
  const app = await service.app();
  const set = vi.spyOn(app, "thread_goal_set").mockRejectedValue(new Error("timeout, token=private-value"));
  const read = vi.spyOn(app, "thread_goal_get").mockResolvedValue(active);
  const first = (await sync())!;
  expect(first.goal_sync_state).toBe("error");
  expect(first.goal_last_error).not.toContain("private-value");
  expect(await sync()).toMatchObject({ goal_sync_state: "active", goal_last_error: null });
  expect(set).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  expect(events()).toEqual(["goal_sync_failed", "goal_set_observed"]);
});

it.each(["active", "error"])("leaves external changes intact when recovering %s", async (goal_sync_state) => {
  const { service, sync, events } = managed({ goal_sync_state });
  const app = await service.app();
  vi.spyOn(app, "thread_goal_get").mockResolvedValue({ goal: { ...active.goal, objective: "operator change" } });
  const set = vi.spyOn(app, "thread_goal_set");
  const clear = vi.spyOn(app, "thread_goal_clear");
  expect(await sync()).toMatchObject({ goal_sync_state: "external_override" });
  expect(await sync("completed")).toMatchObject({ goal_sync_state: "external_override" });
  expect(events()).toEqual(["goal_external_override"]);
  expect(set).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it("rechecks ownership immediately before a completion mutation", async () => {
  const { service, sync, events } = managed({ goal_sync_state: "active", goal_completion_action: "set_complete" });
  const app = await service.app();
  vi.spyOn(app, "thread_goal_get").mockResolvedValue({ goal: { ...active.goal, tokenBudget: 130 } });
  const set = vi.spyOn(app, "thread_goal_set");
  expect(await sync("completed")).toMatchObject({ goal_sync_state: "external_override" });
  expect(events()).toEqual(["goal_external_override"]);
  expect(set).not.toHaveBeenCalled();
});

it("keeps unsupported goals as a status signal rather than a workflow failure", async () => {
  const { service, sync, events } = managed();
  vi.spyOn(await service.app(), "thread_goal_set").mockRejectedValue(new Error("Method not found -32601"));
  const row = (await sync())!;
  expect(row.phase).toBe("planning");
  expect(service.workflows.workflow_goal_status(row)).toMatchObject({ syncState: "unsupported", available: false });
  expect(events()).toEqual(["goal_sync_unsupported"]);
});
