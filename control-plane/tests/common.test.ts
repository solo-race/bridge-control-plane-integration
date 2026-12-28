import { expect, test } from "vitest";
import { canonical_json, optional_bounded_int, safe_codex_timestamp, truncate_text } from "../src/common.js";
import { execution_output_source, keep_settled_turn, tracked_result } from "../src/session_result.js";

test("stable IDs use sorted Unicode keys and preserve separator choices", () => {
  const data = { a: [{ "2": true, "10": "Ω, :" }], b: null };
  expect(canonical_json(data)).toBe('{"a":[{"10":"Ω, :","2":true}],"b":null}');
  expect(canonical_json(data, true)).toBe('{"a": [{"10": "Ω, :", "2": true}], "b": null}');
  expect(truncate_text("🍞é", 1)).toEqual(["🍞...", { original_chars: 2, returned_chars: 1, truncated: true }]);
  expect(() => optional_bounded_int("1e3", 0, 1000, "budget")).toThrow("budget must be an integer");
});

test("normalize Codex timestamps without mistaking epoch seconds for milliseconds", () => {
  for (const n of [1779667205, 1779667205000, 1779667205000000, 1779667205000000000]) {
    expect(safe_codex_timestamp(n)).toEqual(["2026-05-25T00:00:05+00:00", true]);
  }
  expect(safe_codex_timestamp("bad")).toEqual([null, true]);
});

test("only successful output and same-thread completed plans count", () => {
  expect(execution_output_source({ type: "mcpToolCall", result: { content: [{ text: " " }] } })).toBeNull();
  expect(execution_output_source({ type: "commandExecution", exitCode: 1, output: "bad" })).toBeNull();
  expect(execution_output_source({ type: "fileChange", changes: [{ path: "a" }] })).toBe("artifact");
  expect(tracked_result({ thread_id: "a" }, [{ thread_id: "b", status: "completed", text: "plan" }]))
    .toEqual({ produced: false, source: null });
  expect(keep_settled_turn({ status: "failed", completed_at: "then" }, "completed")).toBe(true);
});
