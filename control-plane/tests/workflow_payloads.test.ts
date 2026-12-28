import { describe, expect, test, vi } from "vitest";
import {
  derive_review_workflow_phase, derive_workflow_phase, extract_thread_goal, is_goal_unsupported_error,
  min_staleness, next_review_workflow_action, next_workflow_action, review_workflow_poll_seconds,
  thread_goal_hash, thread_goal_json, thread_goal_to_tool, workflow_event_to_tool, workflow_goal_from_json,
  workflow_goal_hash, workflow_poll_seconds, workflow_review_target,
} from "../src/workflow_payloads.js";

describe("goal identity and public projection", () => {
  test("derives the same digest for equivalent runtime and request goals", () => {
    const hash = workflow_goal_hash("Test 🌳", 1234);
    expect(hash).toBe("a70c59d72f20f322a1ff63be3e0fb057");
    expect(thread_goal_hash({ objective: " Test 🌳 ", tokenBudget: "1234", status: "active" })).toBe(hash);
    for (const tokenBudget of [null, "", 0, 10_000_001, "oops"]) {
      expect(thread_goal_hash({ objective: "Test 🌳", tokenBudget })).toBe("b1ba8d263ace530221263d95286b1286");
    }
    expect(thread_goal_hash({ objective: "   " })).toBeNull();
  });

  test("stores only bounded, redacted public fields and safely reads optional goal state", () => {
    const goal = extract_thread_goal({ goal: { threadId: "t1", objective: "secret=hidden", status: "active", tokensUsed: 0, other: "hidden" } });
    expect(thread_goal_json(goal)).toBe('{"createdAt": null, "objective": "secret=[redacted]", "status": "active", "threadId": "t1", "timeUsedSeconds": null, "tokenBudget": null, "tokensUsed": 0, "updatedAt": null}');
    expect(workflow_goal_from_json(thread_goal_json(goal))).toEqual(thread_goal_to_tool(goal));
    expect(thread_goal_json({})).toBeNull();
    expect(extract_thread_goal({ goal: [] })).toBeNull();
    expect(thread_goal_to_tool({ objective: "x".repeat(1500) })?.objective).toBe("x".repeat(997) + "...");
    for (const value of ["bad", "[]", "", null, "3"]) expect(workflow_goal_from_json(value)).toBeNull();
    expect(is_goal_unsupported_error(new Error("-32601"))).toBe(true);
    expect(is_goal_unsupported_error(new Error("Method not found"))).toBe(true);
    expect(is_goal_unsupported_error(new Error("temporary transport error"))).toBe(false);
  });
});

describe("workflow phase precedence", () => {
  const workflow = { last_error: "old" };
  const ready = { status: "completed", planQuality: "valid_plan" };
  const completed = { status: "completed" };
  const stopped = { status: "interrupted", lastError: "stop" };
  const base = { plan_turn: completed, execution_turn: null, latest_plan: ready, pending_interactions: [] };
  const review = { review_turn: completed, review_operation: stopped, pending_interactions: [] };

  test("pending interactions take priority over failure, then failed operations over late completions", () => {
    const execution = { ...base, execution_turn: completed, execution_operation: stopped };
    expect(derive_workflow_phase(workflow, execution)).toEqual(["failed", "interrupted", "stop"]);
    expect(derive_review_workflow_phase(workflow, review)).toEqual(["failed", "interrupted", "stop"]);
    expect(derive_workflow_phase(workflow, { ...execution, pending_interactions: [{ kind: "approval" }] }))
      .toEqual(["waiting_for_approval", "waiting_for_approval", "old"]);
    expect(derive_review_workflow_phase(workflow, { ...review, pending_interactions: [{ kind: "approval" }, { kind: "user_input" }] }))
      .toEqual(["waiting_for_user_input", "waiting_for_user_input", "old"]);
    expect(derive_workflow_phase(workflow, { ...base, plan_operation: stopped, execution_turn: completed }))
      .toEqual(["completed", "completed", null]);
  });

  test("keeps planning, review, blocker, missing-artifact and ready states distinct", () => {
    expect(derive_workflow_phase({}, { ...base, plan_turn: null, latest_plan: null })).toEqual(["planning", "planning", null]);
    expect(derive_workflow_phase({}, base)).toEqual(["plan_ready", "plan_ready", null]);
    expect(derive_workflow_phase({}, { ...base, latest_plan: { ...completed, text: "maybe" } }))
      .toEqual(["plan_needs_review", "plan_needs_review", null]);
    expect(derive_workflow_phase({}, { ...base, latest_plan: { ...completed, text: "blocked" } }))
      .toEqual(["failed", "failed", "Plan turn completed with a blocker/refusal instead of an executable plan."]);
    expect(derive_workflow_phase({}, { ...base, latest_plan: null }))
      .toEqual(["failed", "failed", "Plan turn completed but no structured plan item was captured."]);
  });

  test("handles orphaned and starting turns without discarding the originating status", () => {
    const lost = { status: "unknown_after_app_server_exit" };
    expect(derive_workflow_phase(workflow, { ...base, execution_operation: lost }))
      .toEqual(["orphaned_after_app_server_exit", lost.status, "old"]);
    expect(derive_workflow_phase(workflow, { ...base, execution_turn: lost }))
      .toEqual(["orphaned_after_app_server_exit", "orphaned_after_app_server_exit", "old"]);
    expect(derive_review_workflow_phase(workflow, { ...review, review_operation: lost }))
      .toEqual(["orphaned", lost.status, "old"]);
    expect(derive_review_workflow_phase(workflow, { ...review, review_turn: null, review_operation: { status: "starting_app_server" } }))
      .toEqual(["queued", "starting_app_server", null]);
    expect(derive_review_workflow_phase(workflow, { ...review, review_turn: { status: "first_message_received" }, review_operation: null }))
      .toEqual(["reviewing", "reviewing", null]);
  });
});

test("workflow recommendations and polling reflect whether a report exists", () => {
  for (const [phase, action, seconds] of [
    ["planning", "wait_plan", 10], ["executing", "wait_execution", 30], ["plan_ready", "execute_plan", 0],
    ["plan_needs_review", "review_plan", 0], ["plan_candidate_found", "adopt_candidate_plan", 0],
    ["completed", "inspect_session_result", 0], ["failed", "inspect_diagnostics", 0],
    ["waiting_for_approval", "answer_pending_interaction", 15],
  ] as const) {
    expect(next_workflow_action(phase, { has_report: false })).toBe(action);
    expect(workflow_poll_seconds(phase)).toBe(seconds);
  }
  expect(next_workflow_action("completed", { has_report: true })).toBe("read_final_report");
  expect(next_review_workflow_action("reviewing", "completed", { has_report: true })).toBe("read_review_report");
  expect(next_review_workflow_action("completed", "completed", { has_report: false })).toBe("inspect_session_result");
  expect(next_review_workflow_action("reviewing", "interrupted", { has_report: false })).toBe("inspect_diagnostics");
  expect(review_workflow_poll_seconds("starting_review", "running")).toBe(5);
  expect(review_workflow_poll_seconds("waiting_for_approval", "completed")).toBe(15);
  expect(review_workflow_poll_seconds("reviewing", "completed")).toBe(0);
});

test("workflow events omit malformed nested data, and staleness uses the newest valid timestamp", () => {
  expect(workflow_review_target({ review_target_json: '{"type":"commit"}' })).toEqual({ type: "commit" });
  expect(workflow_review_target({ review_target_json: "bad" })).toBeNull();
  expect(workflow_event_to_tool({ id: 1, event_type: "phase", workflow_id: "w", details_json: "[]" }))
    .toEqual({ id: 1, workflowId: "w", eventType: "phase", message: null, details: {}, createdAt: null });
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2025-12-20T12:00:00.100Z"));
  try {
    expect(min_staleness([null, "bad"])).toBeNull();
    expect(min_staleness(["2025-12-20T11:59:56Z", "bad", "2025-12-20T12:59:57.500+01:00"])).toBe(2);
    expect(min_staleness(["2025-12-20T12:00:01Z"])).toBe(0);
  } finally {
    now.mockRestore();
  }
});
