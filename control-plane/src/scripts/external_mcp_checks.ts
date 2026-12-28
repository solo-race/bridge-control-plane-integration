import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isObject, type Payload } from "../common.js";
import { TERMINAL_COMMAND_STATUSES } from "./external_mcp_common.js";
import { LiveRun, active_slots, evidence, quick_write_prompt, stamp } from "./external_mcp_report.js";

function compact_baseline(baseline: Payload): Payload {
  const compact: Payload = {};
  for (const [key, value] of Object.entries(baseline)) {
    if (isObject(value) && value.response) {
      const result = value.response.result || {};
      compact[key] = {
        elapsedSeconds: value.elapsedSeconds, ok: result.ok ?? null, isError: result._mcpIsError ?? null,
        status: result.status || result.overallStatus || null,
      };
    } else if (key.startsWith("preflight:")) {
      const result = value.result || {};
      compact[key] = {
        ok: result.ok ?? null, isError: result._mcpIsError ?? null, status: result.overallStatus || result.status || null,
        error: result.error?.code ?? null,
      };
    }
  }
  compact.resolvedSandboxProjectIds = baseline.resolvedSandboxProjectIds;
  return compact;
}

function compact_read(read: Payload): Payload {
  const compact: Payload = { resolvedSandboxProjectIds: read.resolvedSandboxProjectIds };
  for (const [key, value] of Object.entries(read)) {
    if (!isObject(value) || !value.response) continue;
    const result = value.response.result || {};
    compact[key] = {
      elapsedSeconds: value.elapsedSeconds, ok: result.ok ?? null, isError: result._mcpIsError ?? null,
      count: result.returnedCount || result.chats?.length || result.results?.length || 0,
    };
  }
  return compact;
}

function record_error(run: LiveRun, data: Payload, area: string, scenario: string, expected: string) {
  if (data._mcpIsError) {
    const error = data.error ?? {};
    run.finding(area, scenario, expected, (error.code ?? "None") + ": " + (error.message ?? "None"), evidence(error));
  }
}

export async function run_baseline_scenario(run: LiveRun): Promise<Payload> {
  run.start("baseline through daemon");
  const baseline: Payload = { daemonStatus: await run.post("/status", {}, { timeout_seconds: 10, root: run.root }) };
  const calls: [string, string, Payload, number][] = [
    ["worker", "codex_get_worker_status", { include_recent_commands: false }, 5],
    ["queue", "codex_get_queue_status", {}, 5],
    ["concurrency", "codex_get_concurrency_status", {}, 5],
    ["appServer", "codex_get_app_server_status", {}, 5],
    ["health", "codex_health_summary", {}, 5],
    ["runtime", "codex_get_runtime_capabilities", { refresh: true, include_account: true }, 30],
    ["projects", "codex_list_projects", run.list_projects_args(), 30],
  ];
  for (const [key, tool, args, timeout] of calls) {
    const start = performance.now();
    const response = await run.tool(tool, args, timeout);
    const elapsed = performance.now() - start;
    baseline[key] = { elapsedSeconds: Math.round(elapsed) / 1000, response };
    run.public_response_findings(tool, "baseline public response safety", response.result);
    if (elapsed > 5000 && timeout === 5) {
      run.finding(tool, "external-client bounded baseline call", "baseline status/read call returns within 5 seconds",
        "elapsed " + (elapsed / 1000).toFixed(2) + "s", "external daemon call key=" + key, "S3");
    }
    record_error(run, response.result || {}, tool, "external-client baseline structured error",
      "baseline tool succeeds for sandbox/control-plane readiness");
  }
  const runtime = baseline.runtime.response.result;
  const command_id = runtime?.refreshCommandId || runtime?.commandId || runtime?.workerCommand?.commandId;
  if (command_id) {
    const statuses: Payload[] = [];
    for (let i = 0; i < 10; i++) {
      const response = await run.tool("codex_get_worker_command_status", {
        command_id, include_result: false, max_result_chars: 2000,
      }, 5, 5);
      statuses.push(response);
      if (TERMINAL_COMMAND_STATUSES.has(response.result?.status)) break;
      await sleep(1000);
    }
    baseline.runtimeCommandStatuses = statuses;
  }
  const ids = run.project_ids_from_list(baseline.projects.response.result || {});
  baseline.resolvedSandboxProjectIds = ids;
  for (const cwd of run.sandboxes) {
    const name = basename(cwd);
    const response = await run.tool("codex_preflight_project_run", {
      project_id: ids[name] ?? null, cwd, sandbox: "danger-full-access", approval_policy: "never",
      workflow_kind: "plan", live_probe: false, timeout_seconds: 30,
    }, 30);
    baseline["preflight:" + name] = response;
    run.public_response_findings("codex_preflight_project_run", "preflight public response safety " + name, response.result);
    const data = response.result || {};
    if (data._mcpIsError || data.ok === false) {
      run.finding("codex_preflight_project_run", "sandbox preflight " + name, "sandbox project is accepted for live tests",
        (data.error?.code || "not ok") + ": " + (data.error?.message || data.overallStatus || "None"), evidence(data.error || data));
    }
  }
  return run.finish(baseline, { baseline: compact_baseline(baseline) }, "Baseline", 30_000);
}

export async function run_read_scenario(run: LiveRun): Promise<Payload> {
  run.start("read/search/history scenario");
  const projects = await run.tool("codex_list_projects", run.list_projects_args(), 30);
  run.public_response_findings("codex_list_projects", "read public response safety", projects.result);
  const ids = run.project_ids_from_list(projects.result || {});
  const result: Payload = { projects, resolvedSandboxProjectIds: ids };
  for (const [name, project_id] of Object.entries(ids)) {
    if (!project_id) {
      run.finding("codex_list_projects", "resolve sandbox project " + name, "sandbox project id is present",
        "missing project id", evidence(projects));
      continue;
    }
    const start = performance.now();
    const chats = await run.tool("codex_list_project_chats", { project_id, limit: 20, include_preview: false }, 15);
    const elapsed = performance.now() - start;
    result["chats:" + name] = { elapsedSeconds: Math.round(elapsed) / 1000, response: chats };
    run.public_response_findings("codex_list_project_chats", "read public response safety " + name, chats.result);
    if (elapsed > 5000) {
      run.finding("codex_list_project_chats", "bounded list chats " + name, "list_project_chats returns within 5 seconds",
        "elapsed " + (elapsed / 1000).toFixed(2) + "s", "project_id=" + project_id, "S3");
    }
    record_error(run, chats.result || {}, "codex_list_project_chats", "list chats " + name, "listed project id is accepted by chat listing");
  }
  const start = performance.now();
  const search = await run.tool("codex_search_chats", {
    query: "MCP LIVE TEST", refresh_index: true, index_time_budget_seconds: 3, limit: 10, include_snippets: false,
  }, 20);
  const elapsed = performance.now() - start;
  result.search = { elapsedSeconds: Math.round(elapsed) / 1000, response: search };
  run.public_response_findings("codex_search_chats", "search public response safety", search.result);
  if (elapsed > 5000) {
    run.finding("codex_search_chats", "bounded search with small refresh budget", "search returns cached/partial result within 5 seconds",
      "elapsed " + (elapsed / 1000).toFixed(2) + "s", "query=MCP LIVE TEST refresh_index=true budget=3", "S3");
  }
  return run.finish(result, { read: compact_read(result) }, "Read Scenario", 30_000);
}

export async function run_durable_matrix_scenario(run: LiveRun): Promise<Payload> {
  run.start("durable matrix scenario");
  const queue = await run.tool("codex_get_queue_status", {}, 10);
  const result: Payload = { initialQueue: queue, initialConcurrency: await run.tool("codex_get_concurrency_status", {}, 10) };
  const initialSlots = active_slots(queue);
  if (initialSlots !== 0) {
    const reason = initialSlots === null ? "unknown active slots" : "active work present";
    run.finding("codex_get_queue_status", "durable matrix safety gate", "no active turn slots before starting durable matrix",
      reason, evidence(queue.result || {}), "S1");
    return run.finish(result, { ok: false, reason }, "Durable Matrix", 30_000);
  }
  const ids = await run.project_ids();
  result.resolvedSandboxProjectIds = ids;
  const operations: Record<string, string> = {};
  const now = stamp();
  for (const path of run.sandboxes) {
    const name = basename(path);
    const label = "durable-" + name.toLowerCase() + "-" + now;
    const project_id = ids[name];
    if (!project_id) {
      run.finding("codex_list_projects", "resolve " + name + " for durable submit", "project id present", "missing project id", name);
      continue;
    }
    const submit = await run.submit_start_chat({
      project_id, path, label, message: quick_write_prompt(label), agent_id: "external-live-test",
      resource_keys: [name.toLowerCase() + ":durable:" + now], cost_class: "light",
    });
    result["submit:" + name] = submit;
    run.public_response_findings("codex_submit_task", "durable submit response safety " + name, submit.result);
    const data = submit.result || {};
    if (data._mcpIsError || !data.operationId) {
      run.finding("codex_submit_task", "quick sandbox start_chat " + name, "operation accepted into durable queue",
        (data.error?.code || "missing_operation") + ": " + (data.error?.message || "no operationId"), evidence(data.error || data));
      continue;
    }
    operations[name] = data.operationId;
  }
  result.operations = operations;
  const statuses = await run.poll_statuses(operations, { timeout: 240, interval: 15, durable: true });
  result.lastStatuses = statuses;
  for (const [name, status] of Object.entries(statuses)) {
    const data = status.result || {};
    if (data.status !== "completed") {
      run.finding("codex_get_operation_status", "quick durable operation terminal " + name, "quick sandbox operation completes",
        "status=" + (data.status ?? "None"), evidence({
          operationId: data.operationId || operations[name], threadId: data.threadId ?? null, turnId: data.turnId ?? null,
          nextRecommendedAction: data.nextRecommendedAction ?? null, error: data.error ?? null,
        }));
    }
  }
  result.finalQueue = await run.tool("codex_get_queue_status", {}, 10);
  result.finalConcurrency = await run.tool("codex_get_concurrency_status", {}, 10);
  return run.finish(result, { operations }, "Durable Matrix");
}

export async function run_diagnostics_scenario(run: LiveRun): Promise<Payload> {
  run.start("diagnostics scenario");
  const result: Payload = {};
  const calls: [string, string, Payload, number][] = [
    ["diagnostics", "codex_collect_diagnostics", { include_logs: false, include_timeline: true, event_limit: 50, timeline_limit: 50 }, 20],
    ["analyze", "codex_analyze_issue", {
      include_evidence: true, problem_text: "External MCP client routine diagnostics live test.", since_minutes: 120,
    }, 20],
    ["repairDryRun", "codex_repair_issue", {
      action: "validate_paths_and_config", dry_run: true, reason: "external-client diagnostics scenario", timeout_seconds: 30,
    }, 40],
  ];
  for (const [key, tool, args, timeout] of calls) {
    const response = await run.tool(tool, args, timeout);
    result[key] = response;
    run.public_response_findings(tool, "diagnostics public response safety", response.result);
    record_error(run, response.result || {}, tool, "diagnostics scenario tool success", "tool succeeds or returns structured recoverable state");
  }
  return run.finish(result, {}, "Diagnostics");
}
