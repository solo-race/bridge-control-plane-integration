import { describe, expect, it } from "vitest";
import { call_tool_result } from "../src/protocol.js";

describe("MCP result envelope", () => {
  it("keeps text and structuredContent equivalent and does not modify the service reply", () => {
    const reply = { threadId: "thread-1", content: "done ✅" };
    const result = call_tool_result(reply);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ ...reply, ok: true });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent, null, 2) }]);
    expect(reply).not.toHaveProperty("ok");
    expect(call_tool_result({ ok: false }).isError).toBe(true);
    expect(call_tool_result([1]).structuredContent).toEqual({ ok: true, result: [1] });
  });

  it("preserves retry and guidance fields on tool errors", () => {
    const failure = {
      error: { code: "CODEX_BUSY", message: "busy", details: { thread_id: "thread-1" }, retryable: true },
      agentGuidance: { schemaVersion: "agent-guidance/v1", problemState: "wait" },
      agentGuidanceText: "Poll the existing turn.",
    };
    const result = call_tool_result(failure);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, ...failure });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(call_tool_result({ error: { details: "not an object" } }).structuredContent).toEqual({
      ok: false, error: { code: "ERROR", message: "Unknown error", details: {}, retryable: false },
    });
  });
});
