import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { now_iso, type Payload } from "../common.js";
import { OPERATION_TERMINAL_STATUSES } from "../statuses.js";
import { McpStdioClient } from "./mcp_stdio_client.js";

const terminalPhases = new Set(["completed", "failed", "orphaned_after_app_server_exit"]);
const protocolVersion = "2025-01-10";
const usage = "Usage: node dist/scripts/mcp_live_smoke.js [--scenario protocol|safe-operation|full] "
  + "[--cwd DIR] [--project-id ID] [--timeout-seconds SECONDS] [--safe-restart]\n"
  + "The default protocol check runs in isolation. Other scenarios submit real read-only Codex tasks.";
type Client = Pick<McpStdioClient, "request" | "tool">;

export function parse_options(args: string[]) {
  const { values } = parseArgs({ args, options: {
    scenario: { type: "string", default: "protocol" },
    cwd: { type: "string", default: process.cwd() },
    "project-id": { type: "string" },
    "timeout-seconds": { type: "string", default: "240" },
    "safe-restart": { type: "boolean", default: false },
  } });
  const { scenario } = values;
  if (scenario !== "protocol" && scenario !== "safe-operation" && scenario !== "full") {
    throw new Error("Expected --scenario protocol, safe-operation or full.");
  }
  const seconds = values["timeout-seconds"];
  if (!/^[+-]?\d+$/.test(seconds) || !Number.isSafeInteger(Number(seconds))) {
    throw new Error("--timeout-seconds must be an integer.");
  }
  let cwd = resolve(values.cwd);
  try { cwd = realpathSync.native(cwd); } catch { /* Missing path: the control plane validates the requested cwd. */ }
  return { scenario, cwd, project_id: values["project-id"], timeout_seconds: Number(seconds), safe_restart: values["safe-restart"] };
}

type Options = ReturnType<typeof parse_options>;

export function choose_project(projects: Payload[], cwd: string, project_id?: string): [Payload, number] {
  if (project_id) {
    const found = projects.find(p => p.projectId === project_id || p.project_id === project_id);
    if (!found) throw new Error("Requested project_id was not found: " + project_id);
    return [found, 0];
  }
  if (!projects.length) throw new Error("No Codex projects were returned by codex_list_projects.");
  const key = (path: string) => path.replaceAll("\\", "/").toLowerCase();
  const matches = projects.filter(p => key(p.path || "") === key(cwd));
  return [matches[0] ?? projects[0], matches.length];
}

export async function run_protocol(client: Client) {
  const initialized = await client.request("initialize", { protocolVersion });
  const listed = await client.request("tools/list");
  const toolError = await client.request("tools/call", { name: "missing_tool", arguments: {} });
  const rpcError = await client.request("missing/method");
  const tools: Payload[] = listed.result?.tools ?? [];
  return {
    initialize: {
      protocolVersion: initialized.result?.protocolVersion ?? null, serverInfo: initialized.result?.serverInfo ?? null,
    },
    toolsList: {
      toolCount: tools.length, hasOutputSchema: tools.every(tool => Object.hasOwn(tool, "outputSchema")),
      hasHealthSummary: tools.some(tool => tool.name === "codex_health_summary"),
    },
    toolError: {
      isError: toolError.result?.isError ?? null, code: toolError.result?.structuredContent?.error?.code ?? null,
    },
    rpcError: rpcError.error ?? null,
  };
}

async function select(client: Client, { cwd, project_id }: Options) {
  const projects = await client.tool("codex_list_projects");
  const [project, pathCasingMatches] = choose_project(projects.projects ?? [], cwd, project_id);
  const projectId = project.projectId || project.project_id;
  if (!projectId) throw new Error("Selected project has no ID.");
  return { projectId, pathCasingMatches };
}

async function poll(
  client: Client, initial: Payload, method: string, args: Payload,
  timeout: number, interval: number, done: (status: Payload) => boolean,
) {
  let status = initial;
  const deadline = performance.now() + timeout * 1000;
  while (performance.now() < deadline) {
    status = await client.tool(method, { ...args, last_messages: 3, message_max_chars: 4000 });
    if (done(status)) break;
    await sleep(Math.min(deadline - performance.now(), interval * 1000));
  }
  return status;
}

function compact_repair(repair: Payload) {
  const result = repair.result ?? {};
  return {
    ok: repair.ok ?? null, isError: repair._mcpIsError ?? null, repairRunId: repair.repairRunId ?? null,
    action: repair.action ?? null, dryRun: repair.dryRun ?? null, force: repair.force ?? null,
    changed: repair.changed ?? null, restarted: result.restarted ?? null, started: result.started ?? null,
    beforePid: result.beforePid ?? null, afterPid: result.afterPid ?? null, processGeneration: result.processGeneration ?? null,
  };
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

const policy = { approval_policy: "never", sandbox: "read-only" };

async function run_safe_operation(client: Client, options: Options) {
  const project = await select(client, options);
  const stamp = timestamp();
  const marker = "MCP LIVE TEST / DO NOT MODIFY FILES / ITERATION 5 / " + stamp;
  const health = await client.tool("codex_health_summary", { max_recent_errors: 5 });
  const timeout = Math.max(30, Math.min(options.timeout_seconds, 600));
  const submit = {
    ...policy, operation_type: "start_chat", project_id: project.projectId, cwd: options.cwd, title: marker,
    client_request_id: "live-iter5-" + stamp, collaboration_mode: "default", timeout_seconds: Math.min(timeout, 120),
    message: marker + "\nSafe production hardening smoke. Do not modify files. Reply with one short sentence confirming the marker.",
  };
  const submitted = await client.tool("codex_submit_task", submit);
  const operation_id = submitted.operationId || submitted.operation_id;
  if (!operation_id) throw new Error("Task submission returned no operation ID.");
  const duplicate = await client.tool("codex_submit_task", { ...submit, client_request_id: null });
  const status = await poll(client, submitted, "codex_get_operation_status", { operation_id }, timeout, 3,
    s => OPERATION_TERMINAL_STATUSES.has(s.status) && !!s.threadId && !!s.turnId);
  const diagnostics = await client.tool("codex_collect_diagnostics", { operation_id, include_timeline: true, timeline_limit: 50 });
  const analysis = await client.tool("codex_analyze_issue", { operation_id, problem_text: "live regression smoke", include_evidence: false });
  const dry = await client.tool("codex_repair_issue", { action: "recover_stale_operations", operation_id });
  const after = await client.tool("codex_health_summary", { operation_id, max_recent_errors: 5 });
  let safeRestart: Payload = { skipped: true, reason: "safe_restart disabled" };
  if (options.safe_restart || options.scenario === "full") {
    const active = after.activeWork;
    // A failed/missing health snapshot is not evidence of an idle runtime.
    if (after._mcpIsError || !active) safeRestart = { skipped: true, reason: "active work unknown" };
    else if (active.activeTurnCount !== 0 || active.pendingInteractionCount !== 0 || active.pendingRequests !== 0) {
      safeRestart = { skipped: true, reason: "active work present" };
    } else {
      safeRestart = compact_repair(await client.tool("codex_repair_issue", {
        action: "restart_app_server_idle", dry_run: false, timeout_seconds: 30,
      }));
    }
  }
  return {
    ...project, healthBefore: health.overallStatus ?? null, version: health.version ?? null,
    operationId: operation_id, operationStatus: status.status ?? null, threadId: status.threadId ?? null, turnId: status.turnId ?? null,
    duplicate: {
      isError: duplicate._mcpIsError ?? null, code: duplicate.error?.code ?? null, operationId: duplicate.operationId ?? null,
    },
    diagnostics: {
      overallStatus: diagnostics.overallStatus ?? null, diagnosisConfidence: diagnostics.diagnosisConfidence ?? null,
      timelineCount: diagnostics.timeline?.length ?? 0,
    },
    analysisRoot: analysis.likelyRootCause?.category ?? null,
    dryRepair: { action: dry.action ?? null, dryRun: dry.dryRun ?? null, changed: dry.changed ?? null }, safeRestart,
  };
}

async function run_workflow(client: Client, options: Options) {
  const project = await select(client, options);
  const stamp = timestamp();
  const marker = "MCP LIVE TEST / DO NOT MODIFY FILES / ITERATION 5 WORKFLOW / " + stamp;
  const timeout = Math.max(60, Math.min(options.timeout_seconds, 900));
  const started = await client.tool("codex_start_plan_workflow", {
    ...policy, project_id: project.projectId, cwd: options.cwd, title: marker,
    client_request_id: "live-iter5-workflow-" + stamp, timeout_seconds: Math.min(timeout, 120),
    message: marker + "\nPrepare a tiny plan that confirms this smoke test should not modify files.",
  });
  const workflow_id = started.workflowId;
  if (!workflow_id) throw new Error("Workflow submission returned no workflow ID.");
  const status = await poll(client, started, "codex_get_workflow_status", { workflow_id }, timeout, 3,
    s => s.phase === "plan_ready" || terminalPhases.has(s.phase));
  let approved: Payload = {};
  let duplicate: Payload = {};
  let final = status;
  if (status.phase === "plan_ready") {
    const approve = {
      ...policy, workflow_id, client_request_id: "live-iter5-workflow-approve-" + workflow_id,
      message: "Execute the smoke plan without modifying files. Reply with a short final report.",
    };
    approved = await client.tool("codex_approve_plan", { ...approve, timeout_seconds: Math.min(timeout, 120) });
    duplicate = await client.tool("codex_approve_plan", approve);
    final = await poll(client, status, "codex_get_workflow_status", { workflow_id }, timeout, 5, s => terminalPhases.has(s.phase));
  }
  return {
    ...project, workflowId: workflow_id, planOperationId: started.planOperationId ?? null,
    planTurnId: final.planTurnId || status.planTurnId || null, executionOperationId: final.executionOperationId ?? null,
    executionTurnId: final.executionTurnId ?? null, phase: final.phase || status.phase || null, status: final.status || status.status || null,
    latestPlanStatus: (final.latestPlan ?? status.latestPlan)?.status ?? null, finalReportPresent: !!final.finalReport,
    approved: { isError: approved._mcpIsError ?? null, executionOperationId: approved.executionOperationId ?? null },
    duplicateApprove: {
      isError: duplicate._mcpIsError ?? null, idempotent: duplicate.idempotent ?? null,
      executionOperationId: duplicate.executionOperationId ?? null,
    },
  };
}

export async function run_smoke(client: Client, options: Options, startedAt = now_iso()): Promise<Payload> {
  const protocol = await run_protocol(client);
  const { initialize, toolsList, toolError, rpcError } = protocol;
  const ok = initialize.protocolVersion === protocolVersion && initialize.serverInfo?.name === "codex-control-plane-mcp"
    && toolsList.hasOutputSchema && toolsList.hasHealthSummary && toolError.isError === true
    && toolError.code === "INVALID_ARGUMENT" && rpcError?.code === -32601;
  const result: Payload = { ok, scenario: options.scenario, startedAt, protocol };
  if (!ok || options.scenario === "protocol") return result;
  result.safeOperation = await run_safe_operation(client, options);
  if (options.scenario === "full") result.workflow = await run_workflow(client, options);
  return result;
}

async function execute(options: Options) {
  const startedAt = now_iso();
  let root: string | undefined;
  let client: McpStdioClient | undefined;
  try {
    // Never let an ordinary CI protocol check recover operations in a real queue.
    if (options.scenario === "protocol") root = mkdtempSync(join(tmpdir(), "mcp-protocol-"));
    client = new McpStdioClient({
      cwd: root ?? join(import.meta.dirname, "../.."),
      timeout_seconds: Math.max(10, Math.min(options.timeout_seconds, 600)),
      env: root ? {
        CODEX_HOME: root, CODEX_PROJECTS_ROOT: root, CODEX_ALLOWED_ROOTS: root, CODEX_MCP_EXECUTION_MODE: "observe",
        CODEX_MCP_STATE_DB: join(root, "state.sqlite"), CODEX_CONTROL_PLANE_MCP_LOG: join(root, "smoke.log"),
        CODEX_MCP_INSTRUCTIONS_FILE: join(root, "instructions.md"),
      } : process.env,
    });
    return await run_smoke(client, options, startedAt);
  } catch (error) {
    return {
      ok: false, scenario: options.scenario, startedAt,
      error: error instanceof Error ? { type: error.name, message: error.message } : { type: "Error", message: String(error) },
    };
  } finally {
    await client?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

export async function main(args = process.argv.slice(2)) {
  if (args.includes("-h") || args.includes("--help")) { console.log(usage); return 0; }
  let options: Options;
  try { options = parse_options(args); }
  catch (error) { console.error(usage + "\n" + String(error)); return 2; }
  const result = await execute(options);
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
