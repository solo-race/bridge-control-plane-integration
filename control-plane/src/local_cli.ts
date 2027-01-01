#!/usr/bin/env node
import { print_version } from "./build.js";
// Local delegation uses the current Git worktree, never the remote registry.
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isObject, now_iso, type Payload } from "./common.js";
import { project_id_for_path, type ServerConfig } from "./config.js";
import { CodexMcpError, invalid_argument, state_busy, timeout } from "./errors.js";
import { local_config } from "./local_workspace.js";
import { OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES } from "./statuses.js";
import { is_sqlite_busy, LOCK_BUDGET_MS, sqlite_busy_details } from "./storage_database.js";
import { ToolService } from "./tools.js";
import { CentralWorker } from "./worker.js";

const MAX_CHARS = 200_000;
const DEFAULT_TIMEOUT = 7200;
const commands = {
  run: ["[prompt|-]", "Run a task in the foreground, without a worker.", 0, 1],
  submit: ["[prompt|-]", "Queue a task for this worktree's delegate worker.", 0, 1],
  list: ["[--limit NUMBER]", "List recent workspace operations (default: 20, maximum: 200).", 0, 0],
  status: ["operation_id", "Inspect an operation.", 1, 1],
  wait: ["operation_id [--timeout SECONDS]", "Wait for settlement; does not start or stop work.", 1, 1],
  cancel: ["operation_id", "Cancel a queued task or interrupt its live turn.", 1, 1],
  steer: ["operation_id [message|-]", "Queue a message for the current Codex turn.", 1, 2],
  pending: ["[operation_id]", "Show pending input and approval requests.", 0, 1],
  reply: ["interaction_id [answer|-]", 'Answer a pending interaction with JSON, e.g. {"decision":"decline"}.', 1, 2],
  worker: ["", "Serve this worktree's queue until stopped.", 0, 0],
} as const;
type Action = keyof typeof commands;
type Result = [code: number, result: Payload];
const task_options = ["runner", "model", "reasoning-effort", "sandbox", "provider", "model-id", "thinking-level"];

function help(action?: Action): string {
  if (!action) return [
    "Usage: gpt-repo delegate <action> [options]",
    "Delegate in the current Git worktree. No MCP registration required.",
    ...Object.entries(commands).map(([name, [, description]]) => "  " + name.padEnd(10) + description),
  ].join("\n");
  const [params, description] = commands[action];
  const lines = [`Usage: gpt-repo delegate ${action} ${params}`.trimEnd(), description];
  if (action === "run" || action === "submit") {
    lines.push(
      "  --runner codex_app_server|pi_rpc  Codex (default) or native Pi tools (not sandboxed by Codex)",
      "  --model MODEL  --reasoning-effort EFFORT  Codex model and reasoning effort",
      "  --sandbox read-only|workspace-write|danger-full-access  Codex only; default read-only",
      "  --provider PROVIDER  --model-id MODEL  --thinking-level LEVEL  Pi options; supply provider and model together",
      "  --timeout SECONDS  " + (action === "run" ? "Foreground deadline (default: 7200)" : "Pi execution deadline"),
    );
  }
  if (params.includes("|-")) lines.push("Omit the text argument or use - to read from stdin.");
  return lines.join("\n");
}

function integer(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^[+-]?\d+$/.test(value.trim()) || !Number.isSafeInteger(Number(value))) {
    throw invalid_argument("--" + name + " must be an integer.");
  }
  return Number(value);
}

function parse_args([name, ...argv]: string[]) {
  if (name === "--help" || name === "-h") return help();
  if (!Object.hasOwn(commands, name)) throw invalid_argument("Expected a delegation action: " + Object.keys(commands).join(", "));
  const action = name as Action;
  const isTask = action === "run" || action === "submit";
  const flags = isTask ? [...task_options, "timeout"] : action === "wait" ? ["timeout"] : action === "list" ? ["limit"] : [];
  const options: Record<string, { type: "string" }> = Object.fromEntries(flags.map(key => [key, { type: "string" }]));
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      ...options, help: { type: "boolean", short: "h" },
    } });
  } catch (error) {
    throw invalid_argument(error instanceof Error ? error.message : String(error));
  }
  const { help: showHelp, ...flagsParsed } = parsed.values;
  if (showHelp) return help(action);
  const { positionals } = parsed;
  const [params, , min, max] = commands[action];
  if (positionals.length < min || positionals.length > max) {
    throw invalid_argument(`Usage: gpt-repo delegate ${action} ${params}`.trimEnd());
  }
  const values: Record<string, string | undefined> = flagsParsed;
  const runner = values.runner ?? "codex_app_server";
  if (!["codex_app_server", "pi_rpc"].includes(runner)) throw invalid_argument("Expected --runner codex_app_server or pi_rpc.");
  if (values.sandbox !== undefined && !["read-only", "workspace-write", "danger-full-access"].includes(values.sandbox)) {
    throw invalid_argument("Expected --sandbox read-only, workspace-write or danger-full-access.");
  }
  const seconds = integer(values.timeout, "timeout", DEFAULT_TIMEOUT);
  if (seconds < 1) throw invalid_argument("--timeout must be a positive number of seconds.");
  if (values.timeout !== undefined && action === "submit" && runner !== "pi_rpc") {
    throw invalid_argument("Only Pi submissions use an execution timeout.");
  }
  const limit = integer(values.limit, "limit", 20);
  if (limit < 1 || limit > 200) throw invalid_argument("--limit must be between 1 and 200.");
  const task: Payload = { runner };
  for (const key of task_options) if (values[key] !== undefined) task[key.replaceAll("-", "_")] = values[key];
  if (runner === "pi_rpc") task.timeout_seconds = seconds;
  return { action, positionals, task, seconds, limit };
}
type Arguments = Exclude<ReturnType<typeof parse_args>, string>;

async function text(value: string | undefined, signal: AbortSignal): Promise<string> {
  if (value === undefined || value === "-") {
    if (process.stdin.isTTY) throw invalid_argument("Provide a prompt or answer as an argument or via stdin.");
    const stop = () => process.stdin.destroy();
    signal.addEventListener("abort", stop, { once: true });
    try {
      value = "";
      let chars = 0;
      process.stdin.setEncoding("utf8");
      for await (const chunk of process.stdin) {
        value += chunk;
        chars += Array.from(chunk).length;
        if (chars > MAX_CHARS) break; // Do not wait for EOF on an oversized pipe.
      }
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  signal.throwIfAborted();
  if (!value.trim() || Array.from(value).length > MAX_CHARS) {
    throw invalid_argument(`Input must be nonblank and at most ${MAX_CHARS} characters.`);
  }
  return value;
}

function status(service: ToolService, operation_id: string): Payload {
  return service.operations.codex_get_operation_status({ operation_id, message_max_chars: MAX_CHARS });
}

function summary(state: Payload): Payload {
  // Settlement belongs to the operation service, never the wording of a report.
  let report = state.finalReport;
  if ((!report || !Object.keys(report).length) && state.sessionResult?.source === "plan") report = state.turnStatus?.latestPlan;
  const result: Payload = {
    ok: true, runner: state.runner ?? "codex_app_server", promptDisposition: state.runnerState?.promptDisposition ?? null,
    result: report?.text ?? null, truncated: !!report?.truncated, pendingInteractions: state.pendingInteractions ?? [],
  };
  for (const key of ["operationId", "operationType", "projectId", "threadId", "turnId", "status",
    "createdAt", "completedAt", "lastError", "sessionResult", "phase", "executionObservation",
    "reconciliationState", "interruptState", "executionEvidence"]) result[key] = state[key] ?? null;
  if (state.runtimePolicy) result.runtimePolicy = state.runtimePolicy;
  return result;
}

// The app-server process owns its pending interactions. Serialize executors,
// not readers and submitters. SQLite releases the lock even on process death.
function execution_owner(path: string): DatabaseSync | null {
  const lock = new DatabaseSync(join(dirname(path), "executor.sqlite3"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if (is_sqlite_busy(error)) return null;
    throw error;
  }
}

function foreground_tick(worker: CentralWorker, operation_id: string): void {
  // Only start the foreground operation and steering messages for its turn.
  const { storage, operations } = worker.service;
  const row = storage.get_operation(operation_id);
  if (!row) throw invalid_argument("Codex operation was not found.", { operation_id });
  if (OPERATION_STARTABLE_STATUSES.has(row.status)) operations.schedule_operation_if_needed(row);
  else if (row.turn_id) {
    for (const control of storage.list_startable_operations({ now: now_iso() })) {
      if (control.operation_type === "steer_turn" && control.thread_id === row.thread_id && control.turn_id === row.turn_id) {
        operations.schedule_operation_if_needed(control);
      }
    }
  }
  worker.tick_worker_commands();
}

async function wait(service: ToolService, operationId: string, seconds: number, signal: AbortSignal,
  worker?: CentralWorker): Promise<Result> {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    signal.throwIfAborted();
    // A pending Pi outcome belongs to this attempt. If the writer is still
    // busy, poll again rather than scheduling the stale starting_turn row.
    let blocked = false;
    if (worker && performance.now() < deadline) {
      try { service.operations.flush_pi_outcomes(operationId); }
      catch (error) {
        if (!is_sqlite_busy(error)) throw error;
        blocked = true;
      }
    }
    const state = status(service, operationId);
    if (OPERATION_TERMINAL_STATUSES.has(state.status)) {
      const ok = state.status === "completed";
      return [ok ? 0 : 1, { ...summary(state), ok }];
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return [124, {
      ...summary(state), ok: false, ...timeout("Timed out waiting for local delegation.", { operationId }).to_dict(),
    }];
    if (worker && !blocked) foreground_tick(worker, operationId);
    await sleep(Math.min(remaining, 250), undefined, { signal });
  }
}

async function stop_foreground(service: ToolService, operation_id: string): Promise<void> {
  // A foreground deadline is not an interruption receipt. Ask this turn
  // first, then close the dedicated foreground runtime if still unresolved.
  const row = service.storage.get_operation(operation_id);
  if (!row || OPERATION_TERMINAL_STATUSES.has(row.status)) return;
  if (row.turn_id) {
    await service.call("codex_interrupt_turn", { operation_id, thread_id: row.thread_id, turn_id: row.turn_id, timeout_seconds: 2 });
    if (OPERATION_TERMINAL_STATUSES.has(status(service, operation_id).status)) return;
  }
  const task = service.operation_tasks.get(operation_id);
  task?.controller.abort();
  await Promise.allSettled([service.app_server?.stop(), task?.promise]);
  // Only a request known not to have been dispatched may be canceled locally.
  const latest = service.storage.get_operation(operation_id);
  if (latest?.status === "queued" && !latest.lease_owner) {
    service.storage.cancel_queued_operation(operation_id, { now: now_iso() });
  }
}

async function run(service: ToolService, operation_id: string, seconds: number, signal: AbortSignal): Promise<Result> {
  console.error("Local operation: " + operation_id);
  const worker = new CentralWorker(service);
  const stop = () => worker.stop();
  signal.addEventListener("abort", stop, { once: true });
  let result: Result;
  try {
    result = await wait(service, operation_id, seconds, signal, worker);
  } finally {
    signal.removeEventListener("abort", stop);
    worker.stop();
    await worker.drain_worker_commands();
    await stop_foreground(service, operation_id);
  }
  if (result[0] === 124) return [124, { ...result[1], ...summary(status(service, operation_id)), ok: false }];
  return result;
}

async function send_control(service: ToolService, action: string, args: Payload, signal: AbortSignal): Promise<Payload> {
  const available = execution_owner(service.config.state_db_path);
  if (available) {
    available.close();
    throw state_busy("No local executor owns this worktree.");
  }
  const { commandId, error } = await service.call(action, args);
  if (error) throw new CodexMcpError(error.code, error.message);
  if (!commandId) throw new CodexMcpError("LOCAL_CONTROL_FAILED", "Could not queue the requested control action.");
  const deadline = performance.now() + 35_000;
  for (;;) {
    const command = service.worker.codex_get_worker_command_status({ command_id: commandId });
    if (command.status === "completed") return { ok: true, commandId, status: "completed" };
    if (command.status === "unknown" || command.status === "timed_out") {
      throw new CodexMcpError("LOCAL_CONTROL_UNCONFIRMED", "Control effect is not confirmed.", {
        commandId, status: command.status, delivery: command.delivery,
      });
    }
    if (!["queued", "running"].includes(command.status)) {
      throw new CodexMcpError("LOCAL_CONTROL_FAILED", command.lastError || "Control failed.", { commandId });
    }
    if (performance.now() >= deadline) throw timeout("Timed out waiting for the local executor.", { commandId });
    await sleep(100, undefined, { signal });
  }
}

async function reply(service: ToolService, [interaction_id, input]: string[], signal: AbortSignal): Promise<Payload> {
  const raw = await text(input, signal);
  let answer: unknown;
  try { answer = JSON.parse(raw); }
  catch { throw invalid_argument("Expected a JSON answer object using the fields shown by pending."); }
  const fields = ["decision", "decision_payload", "answers", "action", "content", "permissions", "scope", "strict_auto_review"];
  if (!isObject(answer) || !Object.keys(answer).length || Object.keys(answer).some(key => !fields.includes(key))) {
    throw invalid_argument("Expected a JSON answer object using the fields shown by pending.");
  }
  const row = service.storage.get_pending_interaction(interaction_id);
  if (row?.status !== "pending") throw invalid_argument("No matching pending interaction in this worktree.");
  const receipt = await send_control(service, "codex_answer_pending_interaction", { interaction_id, ...answer }, signal);
  return { ...receipt, interactionId: interaction_id, answered: true };
}

async function control_task(service: ToolService, { action, positionals }: Arguments, signal: AbortSignal): Promise<Payload> {
  const [operation_id, message] = positionals;
  let state = status(service, operation_id);
  if (state.operationType !== "start_chat" || OPERATION_TERMINAL_STATUSES.has(state.status)) {
    throw invalid_argument("Expected a nonterminal task operation in this worktree.");
  }
  if (action === "cancel" && state.status === "queued") {
    if (service.storage.cancel_queued_operation(operation_id, { now: now_iso() })) {
      return { ...summary(status(service, operation_id)), interrupted: true };
    }
    state = status(service, operation_id);
  }
  if (!state.turnId || !state.threadId) throw state_busy("The task has not acquired a turn yet. Retry after startup.");
  if (action === "steer") {
    if (state.runner === "pi_rpc") throw invalid_argument("Steering is only supported for Codex turns.");
    return summary(service.operations.codex_submit_task({
      operation_type: "steer_turn", thread_id: state.threadId, expected_turn_id: state.turnId, message: await text(message, signal),
    }));
  }
  const receipt = await send_control(service, "codex_interrupt_turn", {
    operation_id, turn_id: state.turnId, thread_id: state.threadId,
  }, signal);
  const observed = summary(status(service, operation_id));
  return { ...receipt, ...observed, interrupted: observed.status === "interrupted" };
}

async function dispatch(service: ToolService, args: Arguments, signal: AbortSignal): Promise<Result> {
  const { action, positionals, task, seconds, limit } = args;
  const [id] = positionals;
  switch (action) {
    case "run":
    case "submit": {
      const cwd = service.config.projects_root;
      const submitted = service.operations.codex_submit_task({
        ...task, operation_type: "start_chat", cwd, project_id: project_id_for_path(cwd), message: await text(id, signal),
      });
      return action === "submit" ? [0, summary(submitted)] : run(service, submitted.operationId, seconds, signal);
    }
    case "wait": return wait(service, id, seconds, signal);
    case "status": return [0, summary(status(service, id))];
    case "list": {
      const operations = service.storage.list_operations({ limit }).map(({ operation_id }) => {
        const { operationId, operationType, status: state, createdAt } = status(service, operation_id);
        return { operationId, operationType, status: state, createdAt };
      });
      return [0, { ok: true, operations }];
    }
    case "pending":
      if (id && !status(service, id).turnId) return [0, { ok: true, operationId: id, interactions: [] }];
      return [0, service.lifecycle.codex_list_pending_interactions({ operation_id: id })];
    case "reply": return [0, await reply(service, positionals, signal)];
    case "cancel":
    case "steer": return [0, await control_task(service, args, signal)];
    case "worker": {
      const worker = new CentralWorker(service, { interval_seconds: 0.25 });
      const stop = () => worker.stop();
      signal.addEventListener("abort", stop, { once: true });
      try { await worker.run_forever(); }
      finally { signal.removeEventListener("abort", stop); }
      return [0, { ok: true, status: "stopped" }];
    }
  }
}

// A foreground run and its first reader can race to initialize the same DB.
// Yield between failed opens. Never retry dispatch, even for a read command.
async function open_service(config: ServerConfig, signal: AbortSignal): Promise<ToolService> {
  const start = performance.now();
  const latestRetry = start + 1500 - LOCK_BUDGET_MS;
  for (let retries = 0; ; retries++) {
    signal.throwIfAborted();
    try { return new ToolService(config); }
    catch (error) {
      if (!is_sqlite_busy(error)) throw error;
      if (performance.now() + 50 <= latestRetry) {
        await sleep(50, undefined, { signal });
        if (performance.now() <= latestRetry) continue;
      }
      throw state_busy("Local state DB is busy during startup.", {
        ...sqlite_busy_details(error), startupRetries: retries, startupMs: Math.round(performance.now() - start),
      });
    }
  }
}

async function execute(args: Arguments, signal: AbortSignal): Promise<Result> {
  const ownsRuntime = args.action === "worker" || args.action === "run";
  const config = local_config({ execution_mode: ownsRuntime ? "worker" : "client" });
  const lock = ownsRuntime ? execution_owner(config.state_db_path) : null;
  if (ownsRuntime && !lock) {
    throw state_busy("An executor is already active in this worktree. Use submit and wait with a local worker.");
  }
  try {
    // Even a globally installed Codex journal hook must use this local DB.
    process.env.CODEX_MCP_STATE_DB = config.state_db_path;
    const service = await open_service(config, signal);
    try { return await dispatch(service, args, signal); }
    finally { if (args.action !== "worker") await service.close(); } // run_forever closes its own service.
  } finally {
    lock?.close();
  }
}

const remote_config = new Set([
  "CODEX_MCP_ALLOW_CROSS_CONFIG_RECOVERY", "CODEX_WORKSPACE_BRIDGE_CONFIG", "CODEX_CONTROL_PLANE_MCP_CONFIG",
  "GPT_REPO_CONFIG", "REPO_READER_CONFIG", "CODEX_PROJECTS_ROOT", "CODEX_PROJECTS_REGISTRY", "CODEX_ALLOWED_ROOTS",
  "CODEX_KB_HISTORY_PROJECTS_ROOT", "CODEX_MCP_CONFIG", "CODEX_MCP_PERMISSION_MODE",
  "CODEX_MCP_ALLOWED_SANDBOXES", "CODEX_MCP_ALLOWED_APPROVAL_POLICIES",
]);

async function main(argv = process.argv.slice(2)): Promise<number> {
  const shutdown = new AbortController();
  const terminate = () => shutdown.abort(143);
  const interrupt = () => shutdown.abort(130);
  process.once("SIGTERM", terminate);
  process.once("SIGINT", interrupt);
  let output: Result;
  try {
    const parsed = parse_args(argv);
    if (typeof parsed === "string") { console.log(parsed); return 0; }
    for (const key of Object.keys(process.env)) {
      if (/^GIT_/i.test(key) || remote_config.has(key.toUpperCase())) delete process.env[key];
    }
    output = await execute(parsed, shutdown.signal);
  } catch (error) {
    if (error instanceof CodexMcpError) {
      const code = error.code === "INVALID_ARGUMENT" ? 2 : error.code === "CODEX_TIMEOUT" ? 124 : 1;
      output = [code, { ok: false, ...error.to_dict() }];
    } else {
      const message = error instanceof Error ? error.message : String(error);
      output = [1, { ok: false, error: { code: "LOCAL_RUNTIME_ERROR", message } }];
    }
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
  }
  if (shutdown.signal.aborted) return shutdown.signal.reason;
  console.log(JSON.stringify(output[1]));
  return output[0];
}

if (import.meta.main && !print_version()) process.exitCode = await main();
