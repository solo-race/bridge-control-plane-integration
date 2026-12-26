import { expect, it } from "vitest";
import {
  operation_consumes_turn_slot, operation_is_write_turn, operation_request_from_json, operation_thread_id,
  project_key, thread_active_lock,
} from "../src/lock_planner.js";
import { path_key } from "../src/config.js";

it("charges a write slot for inherited profiles and Pi but never pure steering or fork-only actions", () => {
  expect(operation_is_write_turn({}, { sandbox: "read-only" })).toBe(false);
  expect(operation_is_write_turn({}, { sandbox: "read-only" }, { inherit_permissions: true })).toBe(true);
  expect(operation_is_write_turn({}, { runner: "pi_rpc" })).toBe(true);
  for (const sandbox of ["workspace-write", "danger-full-access"]) {
    expect(operation_is_write_turn({ operation_type: "fork_thread" }, { sandbox, message: "go" })).toBe(true);
    expect(operation_is_write_turn({ operationType: "fork_thread" }, { sandbox, message: "  " })).toBe(false);
    expect(operation_consumes_turn_slot({ operationType: "steer_turn" }, { sandbox })).toBe(false);
  }
});

it("uses the canonical project key and resolved turn identity when planning exclusive locks", () => {
  const request = { _resolved_thread_id: " resolved ", thread_id: "raw", chat_id: "id" };
  expect(operation_request_from_json("{")).toEqual({});
  expect(operation_request_from_json("[]")).toEqual({});
  expect(operation_thread_id({ thread_id: "current" }, request)).toBe("current");
  expect(operation_thread_id({}, request)).toBe("resolved");
  expect(project_key({ cwd: "." })).toBe(path_key("."));
  expect(project_key({ cwd: ".", project_id: "p" })).toBe("p");
  expect(thread_active_lock({
    operation_id: "op", thread_id: "th", project_id: "p", worker_id: null, created_at: "a", expires_at: "b",
  })).toMatchObject({ lock_key: "thread:th:active-turn", lock_mode: "exclusive", worker_id: "planned" });
});
