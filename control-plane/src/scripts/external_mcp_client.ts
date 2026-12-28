import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isObject, type Payload } from "../common.js";
import {
  run_baseline_scenario, run_diagnostics_scenario, run_durable_matrix_scenario, run_read_scenario,
} from "./external_mcp_checks.js";
import {
  DEFAULT_HOST, DEFAULT_PORT, McpProcessClient, REPO_ROOT, append_log, current_git_commit, default_mcp_env,
  execution_options, integer_option, load_state, post_daemon, tool_surface_hash, work_paths,
} from "./external_mcp_common.js";
import { LiveRun, effective_allowed_roots, type LiveOptions } from "./external_mcp_report.js";
import {
  run_lifecycle_scenario, run_parallel_stress_scenario, run_steer_interrupt_scenario, run_workflow_review_scenario,
} from "./external_mcp_scenarios.js";

const scenarios = new Map([
  ["baseline", run_baseline_scenario], ["read", run_read_scenario], ["durable-matrix", run_durable_matrix_scenario],
  ["parallel-stress", run_parallel_stress_scenario], ["steer-interrupt", run_steer_interrupt_scenario],
  ["workflow-review", run_workflow_review_scenario], ["lifecycle", run_lifecycle_scenario], ["diagnostics", run_diagnostics_scenario],
]);

export async function run_live_test(options: LiveOptions): Promise<void> {
  const scenario = scenarios.get(options.scenario);
  if (!scenario && options.scenario !== "full") throw new Error("Unknown live-test scenario: " + options.scenario);
  const run = new LiveRun(options);
  run.initialize_report();
  for (const execute of scenario ? [scenario] : scenarios.values()) await execute(run);
}

export function load_json_arg(value?: string): Payload {
  if (!value) return {};
  const text = value.startsWith("@") ? readFileSync(value.slice(1), "utf8") : value;
  const payload: unknown = JSON.parse(text);
  if (!isObject(payload)) throw new Error("JSON argument must be an object.");
  return payload;
}

interface ClientOptions {
  cwd: string;
  server_path?: string;
  timeout_seconds: number;
  execution_mode: string;
}

async function oneshot(options: ClientOptions, call?: { name: string; args: Payload }): Promise<Payload> {
  const client = new McpProcessClient({ ...options, allowed_roots: effective_allowed_roots(undefined, options.cwd) });
  try {
    const initialized = await client.initialize();
    if (call) return { ok: true, tool: call.name, result: await client.tool(call.name, call.args), mcp: client.status() };
    const listed = await client.tools_list();
    const tools = listed.result?.tools ?? [];
    const health = await client.tool("codex_health_summary");
    return {
      ok: true, mode: "oneshot", gitCommit: current_git_commit(options.cwd), mcp: client.status(),
      initialize: initialized.result?.serverInfo ?? null, toolCount: tools.length, toolSurfaceHash: tool_surface_hash(tools),
      healthOverallStatus: health.overallStatus ?? null, healthActiveWork: health.activeWork ?? null,
    };
  } finally {
    await client.close();
  }
}

async function start_daemon(options: ClientOptions & { port: number; force?: boolean; allowed_root?: string[] }): Promise<Payload> {
  const { cwd, port, execution_mode, timeout_seconds } = options;
  const current = await post_daemon("/status", {}, { root: cwd, timeout_seconds: 3 }).catch(() => null);
  if (current?.ok) {
    if (!options.force) return { ok: true, alreadyRunning: true, status: current };
    await post_daemon("/stop", {}, { root: cwd, timeout_seconds: 15 });
  }
  const allowed_roots = effective_allowed_roots(options.allowed_root, cwd);
  const args = [
    join(import.meta.dirname, "external_mcp_client_daemon.js"),
    "--host", DEFAULT_HOST, "--port", String(port), "--execution-mode", execution_mode,
    "--timeout-seconds", String(timeout_seconds), ...(allowed_roots ?? []).flatMap(path => ["--allowed-root", path]),
  ];
  const daemon = spawn(process.execPath, args, {
    cwd, env: default_mcp_env({ cwd, execution_mode, allowed_roots }), detached: true, stdio: "ignore", windowsHide: true,
  });
  let lastError: string | null = null;
  daemon.once("error", err => { lastError = err.message; });
  daemon.unref();
  append_log(work_paths(cwd).log, "daemon_spawned", { pid: daemon.pid, command: [process.execPath, ...args] });
  const deadline = performance.now() + timeout_seconds * 1000;
  while (daemon.pid && performance.now() < deadline) {
    if (daemon.exitCode !== null || daemon.signalCode) {
      lastError = "External MCP daemon exited before initialization: " + (daemon.signalCode ?? daemon.exitCode);
      break;
    }
    // Ignore stale state from a previous daemon until *our* child is ready.
    if (load_state(cwd)?.daemonPid === daemon.pid) {
      try {
        const status = await post_daemon("/status", {}, { root: cwd, timeout_seconds: 3 });
        if (status.ok) return { ok: true, started: true, daemonPid: daemon.pid, allowedRoots: allowed_roots, status };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    await sleep(200);
  }
  if (daemon.pid && daemon.exitCode === null && !daemon.signalCode) daemon.kill();
  return { ok: false, started: false, daemonPid: daemon.pid ?? null, lastError: lastError ?? "Daemon startup timed out." };
}

const help = `External MCP client for live testing without restarting Codex Desktop.
Usage: node dist/scripts/external_mcp_client.js [--timeout-seconds N] [--execution-mode inline|client|worker|observe] COMMAND
  smoke
  daemon-start [--port PORT] [--force] [--allowed-root DIR]...
  daemon-status | daemon-stop | daemon-restart-mcp [--reason TEXT]
  tools-list [--compact]
  call TOOL [--json OBJECT|@FILE] [--daemon]
  run-live-test [--scenario ${[...scenarios.keys(), "full"].join("|")}] [--archive-report]
                [--stress-sleep-seconds N] [--stress-sleep-count N] [--stress-timeout-seconds N] [--poll-interval-seconds N]
Live tests use the authenticated local daemon. Write scenarios can change files in configured test projects.`;

const command_flags = new Map<string, string[]>([
  ["smoke", []], ["daemon-start", ["port", "force", "allowed-root"]], ["daemon-status", []], ["daemon-stop", []],
  ["daemon-restart-mcp", ["reason"]], ["tools-list", ["compact"]], ["call", ["json", "daemon"]],
  ["run-live-test", ["scenario", "archive-report", "stress-sleep-seconds", "stress-sleep-count", "stress-timeout-seconds", "poll-interval-seconds"]],
]);

export async function main(argv = process.argv.slice(2), { cwd = REPO_ROOT, server_path }: { cwd?: string; server_path?: string } = {}): Promise<Payload | void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    "timeout-seconds": { type: "string" }, "execution-mode": { type: "string" },
    port: { type: "string" }, force: { type: "boolean" }, "allowed-root": { type: "string", multiple: true },
    reason: { type: "string" }, compact: { type: "boolean" }, json: { type: "string" }, daemon: { type: "boolean" },
    scenario: { type: "string" }, "archive-report": { type: "boolean" }, "stress-sleep-seconds": { type: "string" },
    "stress-sleep-count": { type: "string" }, "stress-timeout-seconds": { type: "string" }, "poll-interval-seconds": { type: "string" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(help);
  const [command, name] = positionals;
  const flags = command_flags.get(command);
  if (!flags) throw new Error(command ? "Unknown command: " + command : help);
  for (const key of Object.keys(values)) {
    if (!["execution-mode", "timeout-seconds", ...flags].includes(key)) throw new Error(`Unexpected --${key} for ${command}.`);
  }
  if (positionals.length !== (command === "call" ? 2 : 1)) throw new Error("Invalid arguments for " + command + ". Use --help.");
  const options = { ...execution_options(values), cwd, server_path };
  const timeout_seconds = options.timeout_seconds;
  switch (command) {
    case "smoke": return oneshot(options);
    case "daemon-start": return start_daemon({
      ...options, port: integer_option(values.port ?? DEFAULT_PORT, "--port", 0, 65535),
      force: values.force, allowed_root: values["allowed-root"],
    });
    case "daemon-status": return post_daemon("/status", {}, { root: cwd, timeout_seconds: 10 });
    case "daemon-stop": return post_daemon("/stop", {}, { root: cwd, timeout_seconds: 10 });
    case "daemon-restart-mcp": return post_daemon("/restart-mcp", { reason: values.reason ?? "manual_restart" }, { root: cwd, timeout_seconds });
    case "tools-list": {
      const result = await post_daemon("/tools/list", {}, { root: cwd, timeout_seconds });
      if (!values.compact) return result;
      const { ok, toolCount, toolSurfaceHash } = result;
      return { ok, toolCount, toolSurfaceHash, toolNames: (result.tools ?? []).map((tool: Payload) => tool.name) };
    }
    case "call": {
      const args = load_json_arg(values.json);
      if (!values.daemon) return oneshot(options, { name, args });
      return post_daemon("/tools/call", { name, arguments: args, timeout_seconds }, { root: cwd, timeout_seconds: timeout_seconds + 5 });
    }
    case "run-live-test": return run_live_test({
      root: cwd, scenario: values.scenario ?? "baseline", archive_report: values["archive-report"],
      stress_sleep_seconds: integer_option(values["stress-sleep-seconds"] ?? 300, "--stress-sleep-seconds", 0),
      stress_sleep_count: integer_option(values["stress-sleep-count"] ?? 2, "--stress-sleep-count", 0),
      stress_timeout_seconds: integer_option(values["stress-timeout-seconds"] ?? 1800, "--stress-timeout-seconds"),
      poll_interval_seconds: integer_option(values["poll-interval-seconds"] ?? 60, "--poll-interval-seconds"),
    });
  }
}

if (import.meta.main) {
  try {
    const result = await main();
    if (result) {
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Invalid JSON." : error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
