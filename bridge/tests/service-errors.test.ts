import { afterEach, expect, test, vi } from "vitest";
import { RepoReaderError } from "../src/runtime/errors.js";
import { createErrorEnvelope } from "../src/runtime/result-envelope.js";
import { requestFailure, withRequestTelemetry } from "../src/runtime/telemetry.js";
import { safeTool } from "../src/tools/handler-support.js";

afterEach(() => { vi.restoreAllMocks(); });

const request = { request_id: "req_123", http_method: "POST", route: "/mcp" };
const failure = Object.assign(new Error("socket closed: Bearer obscure_access_key\nprivate details"), { code: "ECONNRESET" });

test("transport and tool exceptions include the cause and request ID without a stack or credential", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const transport = await withRequestTelemetry(request, () => requestFailure("transport_request", failure));
  expect(transport.data).toMatchObject({ request_id: "req_123", category: "transport_request", code: "ECONNRESET" });
  expect(transport.message).toContain("socket closed");
  const result = await withRequestTelemetry(request, () =>
    safeTool("repo_git_status", { repo_id: "fixture" }, async () => { throw failure; }));
  expect(result).toMatchObject({ isError: true, structuredContent: {
    error: { message: expect.stringContaining("socket closed"), diagnostics: {
      tool: "repo_git_status", request_id: "req_123", error_code: "ECONNRESET"
    } }
  } });
  expect(JSON.stringify(log.mock.calls)).toContain("mcp_transport_failure");
  expect(JSON.stringify(log.mock.calls)).toContain("tool_exception");
  expect(JSON.stringify([transport, result, log.mock.calls])).not.toMatch(/private details|obscure_access_key|stack/);
});

test("a failed RPC preserves the upstream code, not its private response", () => {
  const result = createErrorEnvelope(new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", "Plane call failed.", {
    diagnostics: {
      category: "upstream_error", upstream_code: "CODEX_STATE_BUSY", tool: "codex_submit_task",
      upstream_message: "private details", debug: "raw payload"
    }
  }));
  expect(result.structuredContent.error.diagnostics).toEqual({
    category: "upstream_error", upstream_code: "CODEX_STATE_BUSY", tool: "codex_submit_task"
  });
  expect(JSON.stringify(result)).not.toMatch(/private details|raw payload/);
});
