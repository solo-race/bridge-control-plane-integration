import { describe, expect, it, vi } from "vitest";
import type { Payload } from "../src/common.js";
import { choose_project, parse_options, run_smoke } from "../src/scripts/mcp_live_smoke.js";

function fixture() {
  const responses: Record<string, Payload> = {
    initialize: { result: { protocolVersion: "2025-01-10", serverInfo: { name: "codex-control-plane-mcp", version: "1" } } },
    "tools/list": { result: { tools: [{ name: "codex_health_summary", outputSchema: {} }] } },
    "tools/call": { result: { isError: true, structuredContent: { error: { code: "INVALID_ARGUMENT" } } } },
    "missing/method": { error: { code: -32601 } },
  };
  const replies: Record<string, Payload[]> = {
    codex_list_projects: [{ projects: [{ projectId: "prj" }] }, { projects: [{ projectId: "prj" }] }],
    codex_health_summary: [
      { overallStatus: "ok", version: "1" },
      { activeWork: { activeTurnCount: 0, pendingInteractionCount: 0, pendingRequests: 0 } },
    ],
    codex_submit_task: [{ operation_id: "op" }, { _mcpIsError: true, error: { code: "DUPLICATE" } }],
    codex_get_operation_status: [{ status: "completed", threadId: "thread", turnId: "turn" }],
    codex_collect_diagnostics: [{ overallStatus: "ok", timeline: [{}] }],
    codex_analyze_issue: [{ likelyRootCause: { category: "none" } }],
    codex_repair_issue: [
      { action: "recover_stale_operations", dryRun: true, changed: false },
      { action: "restart_app_server_idle", changed: true, result: { restarted: true, afterPid: 42 } },
    ],
    codex_start_plan_workflow: [{ workflowId: "wf", planOperationId: "plan" }],
    codex_get_workflow_status: [
      { phase: "plan_ready", planTurnId: "pt", latestPlan: { status: "ready" } },
      { phase: "completed", executionOperationId: "exec", executionTurnId: "et", finalReport: "done" },
    ],
    codex_approve_plan: [
      { _mcpIsError: false, executionOperationId: "exec" },
      { _mcpIsError: false, executionOperationId: "exec", idempotent: true },
    ],
  };
  type Call = (name: string, args?: Payload) => Promise<Payload>;
  const request = vi.fn<Call>(async method => responses[method]);
  const tool = vi.fn<Call>(async name => {
    const next = replies[name]?.shift();
    if (!next) throw new Error("Unexpected tool call: " + name);
    return next;
  });
  return { request, tool, responses, replies };
}

describe("live smoke scenarios", () => {
  it("runs only the stdio protocol probes unless a live scenario is explicit", async () => {
    const client = fixture();
    const report = await run_smoke(client, parse_options(["--safe-restart"]));
    expect(report).toMatchObject({
      ok: true, scenario: "protocol",
      protocol: {
        initialize: { protocolVersion: "2025-01-10" },
        toolsList: { toolCount: 1, hasOutputSchema: true, hasHealthSummary: true },
        toolError: { isError: true, code: "INVALID_ARGUMENT" },
        rpcError: { code: -32601 },
      },
    });
    expect(client.request.mock.calls.map(([method]) => method)).toEqual(["initialize", "tools/list", "tools/call", "missing/method"]);
    expect(client.request).toHaveBeenCalledWith("tools/call", { name: "missing_tool", arguments: {} });
    expect(client.tool).not.toHaveBeenCalled();
  });

  it.each(["initialize", "tools/list", "tools/call", "missing/method"])("aborts live work if %s is broken", async method => {
    const client = fixture();
    client.responses[method] = {};
    expect((await run_smoke(client, parse_options(["--scenario=full"]))).ok).toBe(false);
    expect(client.tool).not.toHaveBeenCalled();
  });

  it("reports duplicate handling and dry repair but does not implicitly restart in safe-operation", async () => {
    const client = fixture();
    const report = await run_smoke(client, parse_options(["--scenario", "safe-operation", "--timeout-seconds", "1"]));
    expect(report.safeOperation).toMatchObject({
      projectId: "prj", operationId: "op", operationStatus: "completed", threadId: "thread", turnId: "turn",
      duplicate: { isError: true, code: "DUPLICATE", operationId: null },
      dryRepair: { dryRun: true, changed: false }, safeRestart: { skipped: true, reason: "safe_restart disabled" },
      diagnostics: { overallStatus: "ok", timelineCount: 1 }, analysisRoot: "none",
    });
    const calls = client.tool.mock.calls.filter(([name]) => name === "codex_submit_task");
    expect(calls[0][1]).toMatchObject({
      project_id: "prj", sandbox: "read-only", approval_policy: "never", timeout_seconds: 30,
      client_request_id: expect.stringMatching(/^live-iter5-\d{8}T\d{6}Z$/),
      message: expect.stringContaining("Do not modify files."),
    });
    expect(calls[1][1]).toEqual({ ...calls[0][1], client_request_id: null });
    expect(report.workflow).toBeUndefined();
    expect(client.tool.mock.calls.filter(([name]) => name === "codex_repair_issue")).toEqual([
      ["codex_repair_issue", { action: "recover_stale_operations", operation_id: "op" }],
    ]);
  });

  it.each(["pendingRequests", "activeTurnCount", "pendingInteractionCount", "unknown"])(
    "does not restart a runtime with %s work", async field => {
      const client = fixture();
      const health = client.replies.codex_health_summary[1];
      if (field === "unknown") delete health.activeWork;
      else health.activeWork[field] = 1;
      const report = await run_smoke(client, parse_options(["--scenario", "safe-operation", "--safe-restart"]));
      expect(report.safeOperation.safeRestart.skipped).toBe(true);
      expect(client.tool.mock.calls.filter(([name]) => name === "codex_repair_issue")).toHaveLength(1);
    },
  );

  it("guards restart and repeats approval idempotently only after plan_ready", async () => {
    const client = fixture();
    const report = await run_smoke(client, parse_options(["--scenario", "full", "--project-id", "prj"]));
    expect(report.safeOperation.safeRestart).toMatchObject({ restarted: true, afterPid: 42 });
    expect(client.tool).toHaveBeenCalledWith("codex_repair_issue", {
      action: "restart_app_server_idle", dry_run: false, timeout_seconds: 30,
    });
    expect(report.workflow).toMatchObject({
      projectId: "prj", workflowId: "wf", planTurnId: "pt", phase: "completed", executionTurnId: "et",
      latestPlanStatus: "ready", finalReportPresent: true, duplicateApprove: { idempotent: true, executionOperationId: "exec" },
    });
    const approve = client.tool.mock.calls.filter(([name]) => name === "codex_approve_plan");
    expect(approve).toHaveLength(2);
    for (const [, args] of approve) expect(args).toMatchObject({
      workflow_id: "wf", client_request_id: "live-iter5-workflow-approve-wf", sandbox: "read-only", approval_policy: "never",
    });
    expect(approve[0][1]?.timeout_seconds).toBe(120);
    expect(approve[1][1]?.timeout_seconds).toBeUndefined();
  });

  it("does not approve failed plans", async () => {
    const client = fixture();
    client.replies.codex_get_workflow_status = [{ phase: "failed" }];
    const report = await run_smoke(client, parse_options(["--scenario", "full"]));
    expect(report.workflow).toMatchObject({ phase: "failed", approved: { isError: null, executionOperationId: null } });
    expect(client.tool.mock.calls.some(([name]) => name === "codex_approve_plan")).toBe(false);
  });

  it("stops instead of polling unscoped results when submission lacks an ID", async () => {
    const client = fixture();
    client.replies.codex_submit_task = [{ _mcpIsError: true }];
    await expect(run_smoke(client, parse_options(["--scenario", "safe-operation"]))).rejects.toThrow("no operation ID");
    expect(client.tool.mock.calls.at(-1)?.[0]).toBe("codex_submit_task");
  });

  it("selects an explicit ID first, then case-insensitive path, then first project", () => {
    const projects = [{ project_id: "a" }, { projectId: "b", path: "C:/test" }, { projectId: "c", path: "C:\\Test" }];
    expect(choose_project(projects, "c:/Test", "a")).toEqual([projects[0], 0]);
    expect(choose_project(projects, "c:/Test", "c")).toEqual([projects[2], 0]);
    expect(choose_project(projects, "c:/Test")).toEqual([projects[1], 2]);
    expect(choose_project(projects, "elsewhere")).toEqual([projects[0], 0]);
    expect(() => choose_project(projects, "elsewhere", "missing")).toThrow("not found");
    expect(() => choose_project([], "elsewhere")).toThrow("No Codex projects");
  });

  it("rejects invalid CLI arguments before creating a subprocess", () => {
    expect(() => parse_options(["--scenario", "other"])).toThrow("scenario");
    expect(() => parse_options(["--timeout-seconds=1.5"])).toThrow("integer");
    expect(() => parse_options(["--restart"])).toThrow();
  });
});
