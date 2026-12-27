import { afterEach, beforeEach, expect, it } from "vitest";
import { McpStorage } from "../src/storage.js";

let storage: McpStorage;
beforeEach(() => { storage = new McpStorage(":memory:"); });
afterEach(() => storage.close());

it("retains workflow links, goals and report state, exposing recent events chronologically", () => {
  storage.create_workflow({
    workflow_id: "wf", client_request_id: "request", project_id: "project", thread_id: "", plan_turn_id: "",
    phase: "planning", status: "planning", created_at: "t1", updated_at: "t1",
  });
  expect(storage.get_workflow_by_client_request_id("request")).toMatchObject({
    workflow_kind: "plan_then_execute", thread_id: "", current_operation_id: null,
    review_operation_id: null, review_source_thread_id: null, review_thread_id: null, review_turn_id: null,
    goal_objective: null, goal_completion_action: "clear", goal_sync_state: "not_configured",
  });
  const updated = {
    current_operation_id: "op-plan", plan_operation_id: "op-plan", review_operation_id: "op-review",
    review_source_thread_id: "thread-source", review_thread_id: "thread-review", review_turn_id: "turn-review",
    review_target_json: '{"type":"uncommittedChanges"}', review_delivery: "detached", latest_plan_item_id: "plan-1",
    latest_plan_hash: "hash-plan", final_report_json: '{"text":"done"}', latest_report_hash: "hash-report", updated_at: "t2",
  };
  storage.update_workflow("wf", { ...updated, project_id: "cannot-change" });
  expect(storage.get_workflow("wf")).toMatchObject({ ...updated, project_id: "project" });
  expect(storage.list_workflows()).toHaveLength(1);
  for (const event_type of ["one", "two", "three"]) storage.record_workflow_event("wf", { event_type, created_at: "t2" });
  expect(storage.list_workflow_events("wf", 2).map(event => event.event_type)).toEqual(["two", "three"]);
});

it("updates worker heartbeats without resetting worker start or queue claims", () => {
  const worker = {
    worker_id: "w", role: "worker", status: "online", pid: 12, hostname: "host",
    config_fingerprint: "fp", started_at: "t1", last_heartbeat_at: "t1",
  };
  storage.upsert_worker(worker);
  storage.upsert_worker({ ...worker, started_at: "t2", pid: 13 });
  storage.update_worker_status("w", { status: "running", last_heartbeat_at: "t3", active_turn_count: 2 });
  expect(storage.get_worker("w")).toMatchObject({
    pid: 13, started_at: "t1", last_heartbeat_at: "t3", status: "running", active_turn_count: 2, active_operation_count: 0,
  });
  expect(storage.list_workers()).toHaveLength(1);
  const schedule = {
    operation_id: "op", agent_id: "agent", priority: "normal", estimated_cost_class: "normal", resource_keys: ["a", "b"],
    queue_status: "queued", queued_reason: null, created_at: "t1", updated_at: "t1",
  };
  storage.upsert_operation_scheduling(schedule);
  storage.update_operation_scheduling("op", {
    queue_status: "scheduled", queued_reason: null, updated_at: "t2", worker_id: "w",
    scheduled_at: "t2", slot_claim: { total: 1 },
  });
  storage.upsert_operation_scheduling({ ...schedule, priority: "low", updated_at: "t3" });
  expect(storage.get_operation_scheduling("op")).toMatchObject({
    queue_status: "scheduled", worker_id: "w", priority: "low", scheduled_at: "t2", updated_at: "t3",
  });
  expect(storage.list_operation_scheduling()[0]).toMatchObject({ operation_status: null, worker_id: "w" });
  expect(JSON.parse(storage.list_operation_scheduling()[0].slot_claim_json)).toEqual({ total: 1 });
});

it("atomically replaces resource locks and never steals another operation's active turn", () => {
  const base = { worker_id: "w", created_at: "t1", expires_at: "t3" };
  const a = { ...base, lock_key: "a" }, b = { ...base, lock_key: "b" };
  storage.replace_resource_locks_for_operation({ operation_id: "one", locks: [a] });
  storage.replace_resource_locks_for_operation({ operation_id: "two", locks: [b] });
  expect(() => storage.replace_resource_locks_for_operation({
    operation_id: "one", locks: [{ ...base, lock_key: "c" }, b],
  })).toThrow(/UNIQUE/);
  expect(storage.list_resource_locks({ operation_id: "one" }).map(row => row.lock_key)).toEqual(["a"]);
  storage.backfill_resource_lock_thread("one", { thread_id: "th", project_id: "proj" });
  storage.backfill_resource_lock_thread("one", { thread_id: "other" });
  for (const id of ["one", "two"]) storage.ensure_thread_active_lock_for_operation(id, {
    ...base, thread_id: "th", project_id: "proj",
  });
  const locks = storage.list_resource_locks({ operation_id: "one" });
  expect(locks).toMatchObject([
    { thread_id: "th", project_id: "proj" }, { thread_id: "th", project_id: "proj" },
  ]);
  expect(locks).toContainEqual(expect.objectContaining({
    lock_key: "thread:th:active-turn", lock_mode: "exclusive", worker_id: "w",
  }));
  expect(storage.list_resource_locks()).toHaveLength(3);
  storage.release_resource_locks_for_operation("one");
  expect(storage.cleanup_resource_locks({ now: "t2" })).toBe(0);
  expect(storage.cleanup_resource_locks({ now: "t3" })).toBe(1);
});

it("queues commands once in FIFO order, and resolves status snapshots by scope", () => {
  for (const id of ["2", "1"]) {
    const command = {
      command_id: id, command_type: "steer", status: "queued", request: { z: true, a: "测试" }, created_at: id, updated_at: id,
    };
    expect(storage.create_worker_command(command)).toBe(true);
    expect(storage.create_worker_command(command)).toBe(false);
    storage.upsert_status_snapshot({ snapshot_key: id, snapshot_type: "worker", scope_id: id, payload: { id }, created_at: id });
  }
  expect(storage.list_worker_commands().map(row => row.command_id)).toEqual(["2", "1"]);
  expect(storage.list_worker_commands({ status: "queued" }).map(row => row.command_id)).toEqual(["1", "2"]);
  storage.update_worker_command("1", { status: "done", request_json: "cannot-change" });
  expect(storage.get_worker_command("1")).toMatchObject({ status: "done", request_json: '{"a": "测试", "z": true}' });
  expect(storage.get_latest_status_snapshot("worker")?.scope_id).toBe("2");
  expect(storage.get_latest_status_snapshot("worker", { scope_id: "1" })?.scope_id).toBe("1");
});
