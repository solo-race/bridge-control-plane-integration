import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isObject, type Payload } from "../common.js";
import { OPERATION_TERMINAL_STATUSES } from "../statuses.js";
import { TERMINAL_COMMAND_STATUSES, utc_now } from "./external_mcp_common.js";
import {
  LiveRun, active_slots, count, evidence, quick_write_prompt, stamp,
} from "./external_mcp_report.js";

function long_running_prompt(id: string, seconds: number, n: number): string {
  return `MCP LIVE TEST / SANDBOX PROJECT / OK TO MODIFY FILES

Работай только внутри текущего тестового проекта.
Создай каталог live_parallel_test/${id}.
Перед каждым ожиданием запиши checkpoint-файл в этот каталог.
Выполни ${n} ожиданий через PowerShell Start-Sleep -Seconds ${seconds}.
После каждого ожидания допиши checkpoint.
В конце создай final_report.json с JSON-полями: scenarioId="${id}", filesCreated, sleepCount=${n}, completed=true.
Не запрашивай подтверждений.`;
}

function compact(response: Payload, fields: string[]): Payload {
  return Object.fromEntries(fields.map(key => [key, response.result?.[key] ?? null]));
}

function status_compact(response: Payload = {}): Payload {
  return compact(response, [
    "operationId", "operationType", "status", "threadId", "turnId", "nextRecommendedAction",
    "queueState", "workerState", "terminalEvidence", "error",
  ]);
}

function queued_count(queue: Payload) {
  const summary = queue.result?.queueSummary ?? {};
  return count(summary.queued) ?? count(summary.queuedCount) ?? count(summary.queuedOperations)
    ?? queue.result?.queued?.length ?? 0;
}

function interrupt(run: LiveRun, operation_id: string) {
  return run.tool("codex_interrupt_turn", { operation_id, timeout_seconds: 30 }, 40);
}

export async function run_parallel_stress_scenario(run: LiveRun): Promise<Payload> {
  run.start("parallel stress scenario");
  const queue = await run.tool("codex_get_queue_status", {}, 10);
  const result: Payload = { initialQueue: queue, initialConcurrency: await run.tool("codex_get_concurrency_status", {}, 10) };
  if (active_slots(queue)) {
    run.finding("codex_get_queue_status", "parallel stress safety gate", "no active test/work slots before starting stress",
      "active turn slots present", evidence(queue.result?.queueSummary ?? {}), "S1");
    return run.finish(result, { ok: false, reason: "active work present" }, "Parallel Stress", 30_000);
  }

  const ids = await run.project_ids();
  result.resolvedSandboxProjectIds = ids;
  const now = stamp();
  const specs: [string, number, string, string][] = [
    ["TestProject1-A", 0, "stress-agent-a", "testproject1:area-a"],
    ["TestProject1-B", 0, "stress-agent-a", "testproject1:area-b"],
    ["TestProject1-C", 0, "stress-agent-b", "testproject1:area-c"],
    ["TestProject2-D", 1, "stress-agent-c", "testproject2:area-a"],
    ["TestProject3-E", 2, "stress-agent-d", "testproject3:area-a"],
  ];
  const operations: Record<string, string> = {};
  for (const [name, index, agent_id, key] of specs) {
    const path = run.sandboxes[index];
    const project = path ? basename(path) : "TestProject" + (index + 1);
    const project_id = ids[project];
    if (!path || !project_id) {
      run.finding("codex_list_projects", "resolve " + project + " for parallel stress", "project id present", "missing project id", project);
      continue;
    }
    const label = "parallel-" + name.toLowerCase() + "-" + now;
    const submit = await run.submit_start_chat({
      project_id, path, label, agent_id, resource_keys: [key], cost_class: "heavy",
      message: long_running_prompt(label, run.options.stress_sleep_seconds ?? 300, run.options.stress_sleep_count ?? 2),
    });
    result["submit:" + name] = submit;
    run.public_response_findings("codex_submit_task", "parallel stress submit " + name, submit.result);
    const data = submit.result || {};
    if (data._mcpIsError || !data.operationId) {
      run.finding("codex_submit_task", "parallel stress submit " + name, "long-running operation accepted into durable queue",
        (data.error?.code || "missing_operation") + ": " + (data.error?.message || "no operationId"), evidence(data.error || data));
      continue;
    }
    operations[name] = data.operationId;
  }
  result.operations = operations;
  const samples: Payload[] = [];
  let sampleCount = 0;
  const statuses = await run.poll_statuses(operations, {
    timeout: run.options.stress_timeout_seconds ?? 1800, interval: run.options.poll_interval_seconds ?? 60,
    async sample(statuses) {
      const queue = await run.tool("codex_get_queue_status", {}, 10);
      const concurrency = await run.tool("codex_get_concurrency_status", {}, 10);
      const app = await run.tool("codex_get_app_server_status", {}, 10);
      const health = await run.tool("codex_health_summary", {}, 10);
      const activeTurnSlots = active_slots(queue);
      samples.push({
        at: utc_now(), activeTurnSlots, queuedCount: queued_count(queue),
        operations: Object.fromEntries(Object.entries(statuses).map(([name, status]) => [name, status_compact(status)])),
        concurrency: concurrency.result?.summary || concurrency.result || null,
        appServerStatus: app.result?.status ?? null, health: health.result?.overallStatus ?? null,
      });
      sampleCount++;
      if (samples.length > 20) samples.shift();
      if (activeTurnSlots > 4) run.finding("codex_get_queue_status", "parallel stress global slot limit",
        "at most 4 active turn slots", "activeTurnSlots=" + activeTurnSlots, evidence(queue.result?.queueSummary ?? {}), "S1");
    },
  });
  result.samples = samples;
  result.lastStatuses = statuses;
  const pending = Object.keys(operations).filter(name => !OPERATION_TERMINAL_STATUSES.has(statuses[name]?.result?.status));
  if (pending.length) {
    run.finding("codex_get_operation_status", "parallel stress terminal completion",
      "all stress operations reach terminal state before scenario timeout", "nonterminal=" + JSON.stringify(pending.toSorted()),
      evidence(Object.fromEntries(pending.map(name => [name, status_compact(statuses[name])]))), "S1");
    result.cleanupInterrupts = {};
    for (const name of pending) result.cleanupInterrupts[name] = await interrupt(run, operations[name]);
  }
  result.finalQueue = await run.tool("codex_get_queue_status", {}, 10);
  result.finalConcurrency = await run.tool("codex_get_concurrency_status", {}, 10);
  return run.finish(result, { operations, sampleCount }, "Parallel Stress", 70_000);
}

async function wait_for_operation(run: LiveRun, operation_id: string, mode: "terminal" | "turn") {
  let latest: Payload = {};
  const deadline = performance.now() + (mode === "turn" ? 180_000 : 240_000);
  while (operation_id && performance.now() < deadline) {
    latest = await run.tool("codex_get_operation_status", {
      operation_id, last_messages: 2, message_max_chars: 1000, progress_events: 5,
    }, 15);
    if (mode === "turn" && latest.result?.threadId && latest.result?.turnId) break;
    if (OPERATION_TERMINAL_STATUSES.has(latest.result?.status)) break;
    await sleep(mode === "turn" ? 5000 : 10_000);
  }
  return latest;
}

async function sandbox(run: LiveRun, project: string, scenario: string) {
  const ids = await run.project_ids();
  const path = run.sandboxes.find(path => basename(path) === project);
  if (!path || !ids[project]) {
    run.finding("codex_list_projects", scenario + " setup", project + " project id", "missing", evidence(ids));
    return null;
  }
  return { path, project_id: ids[project] };
}

export async function run_steer_interrupt_scenario(run: LiveRun): Promise<Payload> {
  run.start("steer/interrupt scenario");
  const project = await sandbox(run, "TestProject1", "steer/interrupt");
  if (!project) return run.finish({}, { ok: false, reason: "missing project" });
  const result: Payload = {};
  const now = stamp();
  const operations: Record<string, string> = {};
  const agent_id = "external-steer-test";
  for (const name of ["target", "interrupt"]) {
    const label = "steer-" + name + "-" + now;
    const submit = await run.submit_start_chat({
      ...project, label, agent_id, message: long_running_prompt(label, run.options.stress_sleep_seconds ?? 300, 1),
      resource_keys: ["testproject1:steer:" + name + ":" + now],
    });
    result["submit:" + name] = submit;
    const data = submit.result || {};
    if (data.operationId) operations[name] = data.operationId;
    else run.finding("codex_submit_task", "steer/interrupt submit " + name, "operation accepted", evidence(data.error || data, 500), name);
  }
  result.operations = operations;
  result.targetReadyStatus = await wait_for_operation(run, operations.target, "turn");
  result.interruptReadyStatus = await wait_for_operation(run, operations.interrupt, "turn");
  const target = result.targetReadyStatus.result ?? {};
  if (target.threadId && target.turnId) {
    const steer = await run.tool("codex_submit_task", {
      operation_type: "steer_turn", thread_id: target.threadId, expected_turn_id: target.turnId,
      message: "MCP LIVE TEST STEER\n\nНе останавливай текущую работу. Добавь файл steer_received.txt в свой scenario-каталог "
        + "и учти это в final_report.json.",
      client_request_id: "external-live:steer-turn-" + now, agent_id, sandbox: "danger-full-access",
      approval_policy: "never", timeout_seconds: 60,
    }, 30);
    result.steerSubmit = steer;
    const data = steer.result || {};
    if (data.operationId) operations.steer = data.operationId;
    else run.finding("codex_submit_task", "steer submit", "steer operation accepted", evidence(data.error || data, 500),
      evidence({ threadId: target.threadId, turnId: target.turnId }));
  } else {
    run.finding("codex_get_operation_status", "steer target readiness", "target operation exposes threadId and turnId",
      evidence(status_compact(result.targetReadyStatus), 500), operations.target ?? "", "S1");
  }
  if (operations.interrupt) result.interruptCommand = await interrupt(run, operations.interrupt);
  if (operations.target) result.targetInterruptCommand = await interrupt(run, operations.target);
  const statuses = await run.poll_statuses(operations, { timeout: 180, interval: 10 });
  result.lastStatuses = statuses;
  for (const [name, status] of Object.entries(statuses)) {
    if (!OPERATION_TERMINAL_STATUSES.has(status.result?.status)) {
      run.finding("codex_get_operation_status", "steer/interrupt terminal " + name, "operation reaches terminal after interrupt",
        "status=" + (status.result?.status ?? "None"), evidence(status_compact(status)), "S1");
    }
  }
  result.finalQueue = await run.tool("codex_get_queue_status", {}, 10);
  return run.finish(result, { operations }, "Steer Interrupt");
}

function compact_workflow_status(response: Payload): Payload {
  const data = response.result ?? {};
  // An empty object/array is not evidence that a plan is ready to approve.
  const present = (value: unknown) => isObject(value) ? Object.keys(value).length > 0
    : Array.isArray(value) ? value.length > 0 : Boolean(value);
  return {
    ...compact(response, [
      "workflowId", "phase", "status", "nextRecommendedAction", "officialTurnId", "canonicalTurnId",
      "latestThreadTurnId", "workflowOperationQueueState", "error",
    ]),
    kind: data.kind || data.workflowKind || null, hasLatestPlan: present(data.latestPlan),
    hasFinalReport: present(data.finalReport),
  };
}

const PLAN_PHASES = new Set(["plan_ready", "ready_for_approval", "failed", "blocked", "completed"]);
const TERMINAL_WORKFLOW_STATUSES = new Set(["completed", "failed", "blocked", "interrupted"]);

async function poll_workflow(run: LiveRun, workflow_id: string, stage: "plan" | "execution" | "review") {
  const statuses: Payload[] = [];
  const deadline = performance.now() + (stage === "execution" ? 420_000 : 360_000);
  while (performance.now() < deadline) {
    const response = await run.tool("codex_get_workflow_status", {
      workflow_id, refresh_live: false, last_messages: 3, message_max_chars: 3000, include_events: true,
    }, 15);
    const latest = compact_workflow_status(response);
    statuses.push(latest);
    if (stage === "plan") {
      if (latest.hasLatestPlan || PLAN_PHASES.has(latest.phase || latest.status)) break;
    } else if (TERMINAL_WORKFLOW_STATUSES.has(latest.status)) break;
    await sleep(stage === "plan" ? 15_000 : 20_000);
  }
  const latest = statuses.at(-1);
  if (stage !== "plan" && !TERMINAL_WORKFLOW_STATUSES.has(latest?.status)) {
    const review = stage === "review";
    run.finding("codex_get_workflow_status", review ? "review workflow terminal" : "plan workflow execution terminal",
      (review ? "review workflow" : "approved workflow execution") + " reaches terminal state within scenario timeout",
      evidence(latest ?? {}, 700), "workflowId=" + workflow_id);
  }
  return statuses;
}

export async function run_workflow_review_scenario(run: LiveRun): Promise<Payload> {
  run.start("workflow/review scenario");
  const project = await sandbox(run, "TestProject3", "workflow/review");
  if (!project) return run.finish({}, { ok: false, reason: "missing project" });
  const now = stamp();
  const controls = { sandbox: "danger-full-access", approval_policy: "never" };
  const scope = { project_id: project.project_id, cwd: project.path, ...controls, timeout_seconds: 60 };
  const plan = await run.tool("codex_start_plan_workflow", {
    ...scope,
    message: "MCP LIVE TEST / SANDBOX PROJECT / OK TO MODIFY FILES\n\n"
      + "Подготовь короткий план для создания live_parallel_test/workflow-" + now + "/workflow_result.json. "
      + "План должен быть конкретным и выполнимым без долгих ожиданий. Не запрашивай подтверждений.",
    title: "MCP LIVE TEST workflow-" + now, client_request_id: "external-live:workflow-plan-" + now,
  }, 30);
  const result: Payload = { planStart: plan };
  const workflowId = plan.result?.workflowId ?? null;
  async function finish(reviewWorkflowId: string | null) {
    result.finalQueue = await run.tool("codex_get_queue_status", {}, 10);
    return run.finish(result, { workflowId, reviewWorkflowId }, "Workflow Review", 70_000);
  }
  if (!workflowId) {
    run.finding("codex_start_plan_workflow", "plan workflow start", "workflowId returned", evidence(plan.result || {}, 700), "workflow start response");
  } else {
    const statuses = await poll_workflow(run, workflowId, "plan");
    result.planStatuses = statuses;
    if (statuses.at(-1)?.hasLatestPlan) {
      const approve = await run.tool("codex_approve_plan", {
        workflow_id: workflowId, client_request_id: "external-live:workflow-approve-" + now, ...controls,
        message: "Implement the approved test plan. Work only inside the current sandbox project. "
          + "Create live_parallel_test/workflow-" + now + "/workflow_result.json with completed=true.",
        output_schema: {
          type: "object", additionalProperties: false,
          properties: { completed: { type: "boolean" }, scenarioId: { type: "string" } }, required: ["completed", "scenarioId"],
        },
      }, 30);
      result.approve = approve;
      if (run.tool_error("codex_approve_plan", "plan workflow approval",
        "approval queues execution operation or returns idempotent durable ack", approve)) return finish(null);
      result.executionStatuses = await poll_workflow(run, workflowId, "execution");
    } else {
      run.finding("codex_get_workflow_status", "plan workflow readiness", "latestPlan appears or terminal blocker is explained",
        evidence(statuses.at(-1) ?? {}, 700), "workflowId=" + workflowId);
    }
  }
  const review = await run.tool("codex_start_review_workflow", {
    ...scope, target_type: "custom", client_request_id: "external-live:review-" + now,
    instructions: "MCP LIVE TEST REVIEW. Review only the sandbox test files. "
      + "Return a compact report; do not run long commands or modify files.",
  }, 30);
  result.reviewStart = review;
  run.tool_error("codex_start_review_workflow", "review workflow start", "review workflow starts and returns workflowId", review);
  const reviewId = review.result?.workflowId ?? null;
  if (reviewId) result.reviewStatuses = await poll_workflow(run, reviewId, "review");
  else run.finding("codex_start_review_workflow", "review workflow start", "workflowId returned",
    evidence(review.result || {}, 700), "review start response");
  return finish(reviewId);
}

async function lifecycle_action(run: LiveRun, name: string, scenario: string, args: Payload, timeout: number) {
  const response = await run.tool(name, { ...args, timeout_seconds: 30 }, 40);
  const statuses: Payload[] = [];
  const command_id = response.result?.commandId;
  const deadline = performance.now() + timeout * 1000;
  while (command_id && performance.now() < deadline) {
    const status = await run.tool("codex_get_worker_command_status", { command_id, include_result: true, max_result_chars: 4000 }, 15);
    statuses.push(status);
    if (TERMINAL_COMMAND_STATUSES.has(status.result?.status)) break;
    await sleep(2000);
  }
  run.tool_error(name, scenario, "lifecycle call delegates to worker command or completes directly", response);
  const latest = statuses.at(-1)?.result ?? {};
  if (!statuses.length) {
    if (command_id) run.finding(name, scenario, "worker command status is pollable",
      "commandId returned but no command status was collected", "commandId=" + command_id);
  } else if (!TERMINAL_COMMAND_STATUSES.has(latest.status)) {
    run.finding(name, scenario, "worker command reaches terminal status within scenario timeout",
      "status=" + (latest.status ?? "None"), evidence(latest));
  } else if (latest.status !== "completed") {
    run.finding(name, scenario, "lifecycle worker command completes successfully",
      "status=" + latest.status + "; lastError=" + (latest.lastError ?? "None"), evidence(latest.result || latest.lastError || latest));
  } else if (isObject(latest.result) && (latest.result._mcpIsError || latest.result.ok === false)) {
    const error = latest.result.error || latest.result;
    run.finding(name, scenario, "lifecycle command result is successful", evidence(error, 500), evidence(error));
  }
  return { response, statuses };
}

function action_id_from_statuses(statuses: Payload[]): string | null {
  for (const status of statuses.toReversed()) {
    const data = status.result;
    const id = data?.result?.actionId || data?.result?.action_id || data?.actionId || data?.action_id;
    if (id) return String(id);
  }
  return null;
}

export async function run_lifecycle_scenario(run: LiveRun): Promise<Payload> {
  run.start("lifecycle scenario");
  const project = await sandbox(run, "TestProject2", "lifecycle");
  if (!project) return run.finish({}, { ok: false, reason: "missing project" });
  const now = stamp();
  const label = "lifecycle-" + now;
  const submit = await run.submit_start_chat({
    ...project, label, message: quick_write_prompt(label), agent_id: "external-lifecycle-test",
    resource_keys: ["testproject2:lifecycle:" + now], cost_class: "light",
  });
  const result: Payload = { submit };
  const operation_id = submit.result?.operationId;
  if (operation_id) result.operationStatus = await wait_for_operation(run, operation_id, "terminal");
  const threadId = result.operationStatus?.result?.threadId;
  if (!threadId) {
    run.finding("codex_get_operation_status", "lifecycle test thread setup", "completed quick operation exposes threadId",
      evidence(status_compact(result.operationStatus), 700), operation_id || "no operation");
    return run.finish(result, { ok: false, reason: "no thread" }, "Lifecycle", 40_000);
  }
  const scope = { thread_id: threadId, project_id: project.project_id };
  for (const action of ["archive", "unarchive"]) {
    const { response, statuses } = await lifecycle_action(run, "codex_" + action + "_thread", action + " completed test thread",
      { ...scope, refresh_catalog: false }, 120);
    result[action] = response;
    result[action + "CommandStatuses"] = statuses;
  }
  const { response, statuses } = await lifecycle_action(run, "codex_start_thread_compaction", "compact completed test thread", scope, 180);
  result.compactionStart = response;
  result.compactionCommandStatuses = statuses;
  const actionId = response.result?.actionId || response.result?.action_id || action_id_from_statuses(statuses);
  if (actionId) {
    const terminal = new Set([...TERMINAL_COMMAND_STATUSES, "partial_success", "ambiguous_after_timeout", "unknown_after_app_server_exit"]);
    result.compactionStatuses = [];
    for (let i = 0; i < 18; i++) {
      const status = await run.tool("codex_get_thread_compaction_status", { action_id: actionId, include_events: false }, 15);
      result.compactionStatuses.push(status.result ?? {});
      if (terminal.has(status.result?.status)) break;
      await sleep(10_000);
    }
  }
  result.pendingInteractions = await run.tool("codex_list_pending_interactions", {}, 15);
  return run.finish(result, { threadId, actionId }, "Lifecycle", 60_000);
}
