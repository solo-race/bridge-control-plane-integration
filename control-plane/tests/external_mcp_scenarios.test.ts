import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { Payload } from "../src/common.js";
import { run_live_test } from "../src/scripts/external_mcp_client.js";
import {
  run_baseline_scenario, run_diagnostics_scenario, run_durable_matrix_scenario, run_read_scenario,
} from "../src/scripts/external_mcp_checks.js";
import {
  run_lifecycle_scenario, run_parallel_stress_scenario, run_steer_interrupt_scenario, run_workflow_review_scenario,
} from "../src/scripts/external_mcp_scenarios.js";
import { discover_sandboxes, effective_allowed_roots, LiveRun, type LiveOptions } from "../src/scripts/external_mcp_report.js";

function scenario(override?: (tool: string, args: Payload) => Payload | undefined, options?: Partial<LiveOptions>) {
  const root = mkdtempSync(join(tmpdir(), "external-live-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const calls: Payload[] = [];
  const output: Payload[] = [];
  const sandboxes = discover_sandboxes(root, {});
  const run = new LiveRun({
    root, sandboxes, scenario: "full", print: result => output.push(result), ...options,
    post: async (path, payload = {}) => {
      if (path === "/status") return { ok: true };
      expect(path).toBe("/tools/call");
      calls.push(payload);
      const { name, arguments: args } = payload;
      const response = override?.(name, args);
      if (response) return { ok: true, result: response };
      const result: Payload = { ok: true, _mcpIsError: false };
      if (name === "codex_list_projects") result.projects = [
        { name: "Other", project_id: "skip" }, { name: "TestProject1", projectId: "one" },
        { name: "TestProject2", project_id: "two" }, { name: "TestProject3", project_id: "three" },
      ];
      if (name === "codex_get_runtime_capabilities") result.workerCommand = { commandId: "refresh" };
      if (name === "codex_get_worker_command_status") result.status = "completed";
      if (name === "codex_list_project_chats") result.chats = [{ title: "chat" }];
      if (name === "codex_submit_task") result.operationId = "op-" + args.client_request_id;
      if (name === "codex_get_operation_status") Object.assign(result, { status: "completed", threadId: "thread", turnId: "turn" });
      if (name === "codex_get_queue_status") result.queueSummary = { activeTurnSlots: 0, queued: 0 };
      return { ok: true, tool: name, result };
    },
  });
  run.initialize_report();
  return { root, run, calls, output, report: () => readFileSync(run.report, "utf8") };
}

it("discovers only configured sandboxes and uses existing parents for daemon fallback", () => {
  const { root, run } = scenario();
  expect(effective_allowed_roots(undefined, root, {})).toBeNull();
  expect(discover_sandboxes(root, { CODEX_MCP_TEST_SANDBOXES: "one;two" })).toEqual(["one", "two"]);
  expect(discover_sandboxes(root, { CODEX_MCP_TEST_PROJECT_ROOT: "projects" })[2]).toBe(join("projects", "TestProject3"));
  const elsewhere = join(root, "elsewhere");
  const projects = discover_sandboxes(root, { CODEX_MCP_TEST_PROJECT_ROOT: elsewhere });
  for (const path of projects) mkdirSync(path, { recursive: true });
  const configured = { CODEX_ALLOWED_ROOTS: root + ";" + elsewhere };
  expect(discover_sandboxes(root, configured)).toEqual(projects);
  expect(effective_allowed_roots(undefined, root, configured)).toBeNull();
  expect(effective_allowed_roots(["override"], root, configured)).toEqual(["override"]);
  mkdirSync(run.sandboxes[0], { recursive: true });
  expect(effective_allowed_roots(undefined, root, {})).toEqual([join(root, "work", "mcp-test-sandboxes")]);
});

it("archives a previous report, numbers escaped findings and bounds JSON sections", () => {
  const { run, root, report, output } = scenario(undefined, { archive_report: true });
  writeFileSync(run.report, "previous");
  run.initialize_report();
  const archive = join(root, "work", "corrective_action_plan_archive");
  expect(readFileSync(join(archive, readdirSync(archive)[0]), "utf8")).toEqual("previous");
  run.start("fixture");
  run.finding("scope|extra", "test", "a", "b\nc", "evidence");
  run.public_response_findings("call", "public", { access_token: "", message: "user@example.invalid", path: "C:/Private" });
  run.finish({ data: "x".repeat(100) }, {}, "Example", 10);
  expect(report()).toContain("scope\\|extra");
  expect(report()).toContain("b<br>c");
  expect(report()).toContain("F-004 | S0");
  expect(report()).toContain("...<truncated by external MCP client>...");
  expect(output[0]).toMatchObject({ findings: 4 });
});

it("runs baseline and read in sequence with compact results, bounded refresh and scoped preflight", async () => {
  const { run, calls, output } = scenario();
  const baseline = await run_baseline_scenario(run);
  expect(baseline.resolvedSandboxProjectIds).toEqual({ TestProject1: "one", TestProject2: "two", TestProject3: "three" });
  expect(baseline.runtimeCommandStatuses).toHaveLength(1);
  expect(calls.find(c => c.name === "codex_get_worker_command_status")?.arguments).toEqual({
    command_id: "refresh", include_result: false, max_result_chars: 2000,
  });
  expect(calls.filter(c => c.name === "codex_preflight_project_run").map(c => c.arguments.live_probe)).toEqual([false, false, false]);
  await run_read_scenario(run);
  expect(calls.at(-1)?.arguments).toMatchObject({ refresh_index: true, index_time_budget_seconds: 3, include_snippets: false });
  expect(output[0]).toMatchObject({ ok: true, findings: 0, baseline: { worker: { ok: true } } });
  expect(output[1]).toMatchObject({ ok: true, findings: 0, read: { "chats:TestProject3": { count: 1 } } });
});

it("does not submit a durable matrix against an active queue", async () => {
  const { run, calls, output } = scenario(name => name === "codex_get_queue_status" ? { queueSummary: { activeTurnSlots: 1 } } : undefined);
  await run_durable_matrix_scenario(run);
  expect(calls).toHaveLength(2);
  expect(output[0]).toMatchObject({ ok: false, reason: "active work present", findings: 1 });
});

it("does not mistake missing or malformed queue evidence for zero active slots", async () => {
  for (const start of [run_durable_matrix_scenario, run_parallel_stress_scenario]) {
    for (const result of [{}, { queueSummary: { activeTurnSlots: [{}] } }, { _mcpIsError: true, queueSummary: { activeTurnSlots: 0 } }]) {
      const { run, calls, output } = scenario(name => name === "codex_get_queue_status" ? result : undefined);
      await start(run);
      expect(calls).toHaveLength(2);
      expect(output[0]).toMatchObject({ ok: false, reason: "unknown active slots", findings: 1 });
    }
  }
});

it("submits scoped durable requests, tracks terminal errors and uses only dry-run repairs", async () => {
  const { run, calls, output, report } = scenario((tool, args) => {
    if (tool === "codex_get_operation_status" && args.operation_id.includes("testproject2")) return { status: "failed" };
    if (tool === "codex_analyze_issue") return { _mcpIsError: true, error: { code: "TEST", message: "unavailable" } };
  });
  const matrix = await run_durable_matrix_scenario(run);
  expect(Object.keys(matrix.operations)).toEqual(["TestProject1", "TestProject2", "TestProject3"]);
  expect(calls.find(c => c.name === "codex_submit_task")?.arguments).toMatchObject({
    operation_type: "start_chat", estimated_cost_class: "light", project_id: "one", cwd: run.sandboxes[0],
    message: expect.stringContaining("quick_result.json"),
  });
  await run_diagnostics_scenario(run);
  expect(calls.at(-1)).toMatchObject({ name: "codex_repair_issue", arguments: { dry_run: true } });
  expect(output.map(x => x.findings)).toEqual([1, 2]);
  expect(report()).toContain("F-002 | S2 | codex_analyze_issue");
});

it("applies the stress gate before submission and only cleans up accepted operations on timeout", async () => {
  const blocked = scenario(name => name === "codex_get_queue_status" ? { queueSummary: { activeTurnSlots: 1 } } : undefined);
  await run_parallel_stress_scenario(blocked.run);
  expect(blocked.calls.map(call => call.name)).toEqual(["codex_get_queue_status", "codex_get_concurrency_status"]);
  expect(blocked.output[0]).toMatchObject({ ok: false, reason: "active work present", findings: 1 });
  const { run, calls, output } = scenario((name, args) => {
    if (name === "codex_submit_task" && args.project_id === "three") return { _mcpIsError: true };
  }, { stress_timeout_seconds: 0 });
  const stress = await run_parallel_stress_scenario(run);
  expect(Object.keys(stress.operations)).toHaveLength(4);
  expect(calls.filter(c => c.name === "codex_interrupt_turn").map(c => c.arguments.operation_id)).toEqual(Object.values(stress.operations));
  expect(output[0]).toMatchObject({ findings: 2, sampleCount: 0 });
});

it("samples five parallel operations with distinct keys and counts global slot overruns", async () => {
  let queues = 0;
  const { run, calls, output } = scenario(name => {
    if (name === "codex_get_queue_status" && queues++ === 1) return { queueSummary: { activeTurnSlots: 5, queued: 1 } };
  }, { stress_sleep_seconds: 31, stress_sleep_count: 4 });
  const stress = await run_parallel_stress_scenario(run);
  expect(stress.samples).toHaveLength(1);
  expect(stress.samples[0]).toMatchObject({ activeTurnSlots: 5, queuedCount: 1 });
  expect(output[0]).toMatchObject({ findings: 1, sampleCount: 1 });
  const tasks = calls.filter(c => c.name === "codex_submit_task").map(c => c.arguments);
  expect(new Set(tasks.flatMap(t => t.resource_keys)).size).toBe(5);
  expect(tasks.map(task => task.project_id)).toEqual(["one", "one", "one", "two", "three"]);
  expect(tasks[0].message).toContain("4 ожиданий через PowerShell Start-Sleep -Seconds 31");
  expect(tasks[0].estimated_cost_class).toBe("heavy");
  expect(stress.cleanupInterrupts).toBeUndefined();
});

it("steers only an observed turn and interrupts the two underlying tests, not the steering request", async () => {
  const { run, calls, output } = scenario();
  const steer = await run_steer_interrupt_scenario(run);
  expect(calls.filter(c => c.name === "codex_submit_task").at(-1)?.arguments).toMatchObject({
    operation_type: "steer_turn", thread_id: "thread", expected_turn_id: "turn",
  });
  expect(calls.filter(c => c.name === "codex_interrupt_turn").map(c => c.arguments.operation_id))
    .toEqual([steer.operations.interrupt, steer.operations.target]);
  expect(output[0]).toMatchObject({ findings: 0 });
  const missing = scenario(name => name === "codex_get_operation_status" ? { status: "failed" } : undefined);
  await run_steer_interrupt_scenario(missing.run);
  expect(missing.calls.some(c => c.arguments.operation_type === "steer_turn")).toBe(false);
  expect(missing.output[0]).toMatchObject({ findings: 1 });
});

it("only approves a ready plan with a schema and aborts before review on approval failure", async () => {
  for (const reject of [true, false]) {
    let polls = 0;
    const { run, calls, output } = scenario(name => {
      if (name === "codex_start_plan_workflow") return { workflowId: "plan" };
      if (name === "codex_get_workflow_status") return polls++ === 0
        ? { phase: "plan_ready", latestPlan: { text: "plan" } } : { status: "completed", finalReport: { completed: true } };
      if (name === "codex_approve_plan" && reject) return { ok: false, error: { code: "test" } };
      if (name === "codex_start_review_workflow") return { workflowId: "review" };
    });
    const workflow = await run_workflow_review_scenario(run);
    expect(calls.find(c => c.name === "codex_approve_plan")?.arguments.output_schema.required).toEqual(["completed", "scenarioId"]);
    expect(calls.filter(c => c.name === "codex_get_workflow_status").every(c => !c.arguments.refresh_live)).toBe(true);
    expect(output[0]).toMatchObject({ findings: reject ? 1 : 0, workflowId: "plan", reviewWorkflowId: reject ? null : "review" });
    if (reject) expect(workflow.reviewStart).toBeUndefined();
    else {
      expect(workflow.executionStatuses[0].hasFinalReport).toBe(true);
      expect(workflow.reviewStatuses[0].status).toBe("completed");
    }
  }
});

it("polls the action returned by direct compaction", async () => {
  const { run, calls } = scenario(name => {
    if (name === "codex_start_thread_compaction") return { actionId: "direct" };
    if (name === "codex_get_thread_compaction_status") return { status: "completed" };
  });
  const result = await run_lifecycle_scenario(run);
  expect(result.compactionStatuses).toEqual([{ status: "completed" }]);
  expect(calls.at(-2)?.arguments).toEqual({ action_id: "direct", include_events: false });
});

it("polls delegated lifecycle commands and extracts nested action IDs and errors", async () => {
  const { run, calls, output, report } = scenario((name, args) => {
    if (name === "codex_archive_thread" || name === "codex_unarchive_thread" || name === "codex_start_thread_compaction") {
      return { commandId: name };
    }
    if (name === "codex_get_worker_command_status") {
      if (args.command_id === "codex_archive_thread") return { status: "failed", lastError: "archive failed" };
      if (args.command_id === "codex_unarchive_thread") return { status: "completed", result: { ok: false, error: "nested" } };
      return { status: "completed", result: { actionId: "compact" } };
    }
    if (name === "codex_get_thread_compaction_status") return { status: "ambiguous_after_timeout" };
  });
  const lifecycle = await run_lifecycle_scenario(run);
  expect(lifecycle.compactionStatuses).toEqual([{ status: "ambiguous_after_timeout" }]);
  expect(calls.at(-2)?.arguments).toEqual({ action_id: "compact", include_events: false });
  expect(calls.at(-1)?.name).toBe("codex_list_pending_interactions");
  expect(output[0]).toMatchObject({ findings: 2, threadId: "thread", actionId: "compact" });
  expect(report()).toContain("lifecycle command result is successful");
  expect(report()).toContain("archive failed");
});

it("does not run out-of-scope scenarios when test projects or test threads are missing", async () => {
  const { run, calls, output } = scenario(name => name === "codex_list_projects" ? { projects: [] } : undefined);
  for (const scenario of [run_lifecycle_scenario, run_steer_interrupt_scenario, run_workflow_review_scenario]) await scenario(run);
  expect(calls.map(c => c.name)).toEqual(Array(3).fill("codex_list_projects"));
  expect(output.map(o => o.reason)).toEqual(Array(3).fill("missing project"));
  const missing = scenario(name => name === "codex_get_operation_status" ? { status: "failed" } : undefined);
  await run_lifecycle_scenario(missing.run);
  expect(missing.output[0]).toMatchObject({ ok: false, reason: "no thread", findings: 1 });
  expect(missing.calls.at(-1)?.name).toBe("codex_get_operation_status");
});

it("runs all eight fixture scenarios in legacy order and initializes the full report just once", async () => {
  const { run, report, output } = scenario(name => {
    if (name === "codex_start_plan_workflow") return { workflowId: "plan" };
    if (name === "codex_start_review_workflow") return { workflowId: "review" };
    if (name === "codex_get_workflow_status") return { latestPlan: { text: "fixture" }, status: "completed" };
  });
  await run_live_test(run.options);
  expect(output).toHaveLength(8);
  expect(output.every(result => result.findings === 0 && result.ok)).toBe(true);
  expect(report().match(/^## .+ Payload$/gm)).toEqual([
    "## Baseline Payload", "## Read Scenario Payload", "## Durable Matrix Payload", "## Parallel Stress Payload",
    "## Steer Interrupt Payload", "## Workflow Review Payload", "## Lifecycle Payload", "## Diagnostics Payload",
  ]);
  await run_live_test({ ...run.options, scenario: "read" });
  expect(report().match(/^## .+ Payload$/gm)).toEqual(["## Read Scenario Payload"]);
});

it("does not approve an empty plan returned at a terminal phase", async () => {
  const { run, calls } = scenario(name => {
    if (name === "codex_start_plan_workflow") return { workflowId: "plan" };
    if (name === "codex_get_workflow_status") return { phase: "failed", latestPlan: {} };
  });
  await run_workflow_review_scenario(run);
  expect(calls.some(c => c.name === "codex_approve_plan")).toBe(false);
});
