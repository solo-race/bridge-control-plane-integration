#!/usr/bin/env node
import { print_version } from "./build.js";
import { lstatSync } from "node:fs";
import { OPERATION_TERMINAL_STATUSES } from "./statuses.js";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isObject, parse_iso, type Payload } from "./common.js";
import { is_absolute_path, migration_state_path, ServerConfig } from "./config.js";
import { SERVER_NAME, WORKER_COMMAND_TOOLS } from "./tool_schemas.js";

const installedServer = join(import.meta.dirname, "server.js");

interface ServerEntry {
  command: string;
  args?: string[];
  env: Record<string, string>;
}

async function standalone_server({ state_db, projects_root, allowed_root }: {
  state_db: string; projects_root: string; allowed_root?: string[];
}): Promise<ServerEntry> {
  const { absolute_path } = await import("./hook_installer.js");
  const roots = allowed_root?.length ? allowed_root : [projects_root];
  return {
    command: SERVER_NAME,
    env: {
      CODEX_MCP_STATE_DB: absolute_path(state_db),
      CODEX_PROJECTS_ROOT: absolute_path(projects_root),
      CODEX_ALLOWED_ROOTS: roots.map(absolute_path).join(";"),
    },
  };
}

function bridge_server(path: string, config: ServerConfig): ServerEntry {
  // Keep the binding live: do not copy Bridge grants into a second allowlist.
  const bin = process.env.CODEX_WORKSPACE_PLANE_BIN;
  const executable = config.bridge_executable
    ?? (bin ? join(bin, SERVER_NAME + (process.platform === "win32" ? ".exe" : "")) : installedServer);
  if (typeof executable !== "string" || !is_absolute_path(executable) || !is_absolute_path(config.codex_home)) {
    throw new Error("Bridge requires an absolute MCP executable and Codex home.");
  }
  const env: Record<string, string> = {
    CODEX_WORKSPACE_BRIDGE_CONFIG: path,
    CODEX_MCP_EXECUTION_MODE: "client",
    CODEX_MCP_STATE_DB: config.state_db_path,
    CODEX_HOME: config.codex_home,
  };
  for (const key of [
    "CODEX_CONTROL_PLANE_MCP_CONFIG", "CODEX_MCP_PERMISSION_MODE", "CODEX_MCP_PI_BINARY", "CODEX_BINARY_PATH",
    "CODEX_MCP_DEFAULT_MODEL", "CODEX_MCP_DEFAULT_EFFORT", "CODEX_MCP_DEFAULT_APPROVAL_POLICY",
    "CODEX_MCP_DEFAULT_SANDBOX", "CODEX_MCP_DEFAULT_SANDBOX_POLICY",
    "CODEX_MCP_ALLOWED_SANDBOXES", "CODEX_MCP_ALLOWED_APPROVAL_POLICIES",
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // JavaScript entrypoints need neither a PATH shim nor shell execution.
  return /\.[cm]?js$/i.test(executable)
    ? { command: process.execPath, args: [executable], env } : { command: executable, env };
}

async function protocol_smoke({ state_db, bridge_server: bridge }: {
  state_db?: string; bridge_server?: ServerEntry;
}): Promise<Payload> {
  const env = { ...process.env, ...bridge?.env };
  if (!bridge && state_db) env.CODEX_MCP_STATE_DB = (await import("./hook_installer.js")).absolute_path(state_db);
  const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-01-10" } };
  const child = spawnSync(bridge?.command ?? process.execPath, bridge ? bridge.args ?? [] : [installedServer], {
    env, input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 15_000, windowsHide: true,
  });
  if (child.error) throw child.error;
  const first = child.stdout.trim().split(/\r?\n/, 1)[0];
  const frame = first ? JSON.parse(first) : null;
  const serverInfo = isObject(frame?.result?.serverInfo) ? frame.result.serverInfo : {};
  return { ok: child.status === 0 && serverInfo.name === SERVER_NAME, returnCode: child.status, serverInfo };
}

function parse_options([command, ...args]: string[], bridge: boolean) {
  if (!["init", "doctor", "print-config", "check-idle"].includes(command)) throw new Error("Expected an admin command.");
  if (command === "check-idle" && !bridge) throw new Error("check-idle requires CODEX_WORKSPACE_BRIDGE_CONFIG.");
  const { values } = parseArgs({ args, options: {
    "state-id": { type: "string" }, "allow-missing-db": { type: "boolean" },
    "skip-hooks": { type: "boolean" }, "skip-smoke": { type: "boolean" }, "state-db": { type: "string" },
    "codex-home": { type: "string" }, "projects-root": { type: "string" }, "allowed-root": { type: "string", multiple: true },
  } });
  // In Bridge mode the worker and the client must use the same projects and DB.
  const allowed = new Set<string>();
  if (command === "check-idle") allowed.add("state-id").add("allow-missing-db");
  if (command === "init") allowed.add("skip-hooks");
  if (command === "init" || command === "doctor") allowed.add("skip-smoke");
  if (!bridge) {
    allowed.add("state-db");
    if (command !== "print-config") allowed.add("codex-home");
    if (command !== "doctor") allowed.add("projects-root").add("allowed-root");
  }
  for (const key of Object.keys(values)) {
    if (!allowed.has(key)) throw new Error("Unexpected option --" + key);
  }
  return { command, values };
}

async function execute({ command, values }: ReturnType<typeof parse_options>, path?: string): Promise<Payload> {
  if (command === "check-idle") {
    const id = values["state-id"];
    if (!id || !/^[a-f0-9]{64}$/.test(id)) throw new Error("Expected the Bridge state ID.");
    const database = migration_state_path(id);
    if (!lstatSync(database, { throwIfNoEntry: false })) {
      if (!values["allow-missing-db"]) {
        throw new Error("Plane database not found: " + database + ". Check the service environment; only use --allow-missing-db if never initialized.");
      }
      return { ok: true, database: "absent" };
    }
    const { DatabaseSync } = await import("node:sqlite");
    const { command_status, worker_row_to_tool } = await import("./worker_service.js");
    const { has_local_pid, local_process_exited, worker_command } = await import("./worker_commands.js");
    const { INTERACTION_ROWS } = await import("./storage_diagnostics.js");
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      db.exec("BEGIN"); // One read-only snapshot across all queues.
      const terminal = [...OPERATION_TERMINAL_STATUSES];
      const active = db.prepare(`SELECT 1 FROM codex_operations WHERE status NOT IN (${terminal.map(() => "?")}) LIMIT 1`).get(...terminal);
      const now = Date.now();
      const pending = db.prepare(`SELECT status, expires_at FROM ${INTERACTION_ROWS}
        WHERE status IN ('pending', 'receipt_pending')`).iterate();
      for (const row of pending) {
        // A deferred receipt still needs reconciliation even after expiry.
        if (row.status === "pending" && (parse_iso(row.expires_at) ?? Infinity) <= now) continue;
        throw new Error("Drain pending interactions before migration.");
      }
      const commands = db.prepare(`SELECT c.*, w.hostname, w.pid, w.status AS owner_status
        FROM codex_worker_commands c LEFT JOIN codex_workers w ON w.worker_id = c.worker_id
        WHERE c.status IN ('queued', 'running')`).iterate();
      for (const row of commands) {
        if (command_status(row) === "timed_out") continue;
        // The Worker never reclaims running maintenance commands. Directed
        // controls still need reconciliation; a stale heartbeat is not exit.
        const command = worker_command(row);
        if (row.status === "running" && WORKER_COMMAND_TOOLS.has(command.request.toolName) && !command.directed
          && parse_iso(row.created_at) !== null && command.deadline <= now
          && (row.owner_status === "stopped" || local_process_exited(row))) continue;
        throw new Error("Drain Worker commands before migration.");
      }
      const workers = db.prepare("SELECT * FROM codex_workers WHERE status = 'running'").all();
      const live = workers.some(row => has_local_pid(row)
        ? !local_process_exited(row) : worker_row_to_tool(row).effectiveStatus === "running");
      if (active || live) {
        throw new Error("Drain pending operations and stop the Worker before migration.");
      }
      return { ok: true, idle: true };
    } finally {
      db.close();
    }
  }
  const config = path !== undefined ? ServerConfig.load() : undefined;
  const bridge = config ? bridge_server(path!, config) : undefined;
  const codex_home = config?.codex_home ?? values["codex-home"];
  const state_db = config?.state_db_path ?? values["state-db"];
  if (command === "doctor") {
    const { doctor_hooks, hook_status } = await import("./hook_installer.js");
    const hooks = doctor_hooks({ codex_home, state_db });
    const protocolSmoke = values["skip-smoke"] ? { skipped: true } : await protocol_smoke({ state_db, bridge_server: bridge });
    return { ok: hooks.ok && protocolSmoke.ok !== false, hooks, protocolSmoke, status: hook_status({ codex_home }) };
  }
  const server = bridge ?? await standalone_server({
    state_db: state_db ?? join("state", "codex-mcp-state.sqlite3"),
    projects_root: values["projects-root"] ?? process.cwd(), allowed_root: values["allowed-root"],
  });
  const mcpClientConfig = { mcpServers: { [SERVER_NAME]: server } };
  if (command === "print-config") return { ok: true, mcpClientConfig };
  const stateDb = server.env.CODEX_MCP_STATE_DB;
  const { install_hooks } = await import("./hook_installer.js");
  const hooks = values["skip-hooks"] ? { skipped: true } : install_hooks({ codex_home, state_db: stateDb });
  const protocolSmoke = values["skip-smoke"] ? { skipped: true } : await protocol_smoke({ state_db: stateDb, bridge_server: bridge });
  return { ok: hooks.ok !== false && protocolSmoke.ok !== false, stateDb, hooks, protocolSmoke, mcpClientConfig };
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const path = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG;
  const usage = "Usage: codex-control-plane-mcp-admin <init|doctor|print-config> [--skip-hooks] [--skip-smoke]"
    + (path === undefined ? " [--state-db FILE] [--projects-root DIR] [--allowed-root DIR] [--codex-home DIR]" : "")
    + "\n       codex-control-plane-mcp-admin check-idle --state-id HEX [--allow-missing-db] (Bridge only)";
  if (args.includes("-h") || args.includes("--help")) { console.log(usage); return 0; }
  let options;
  try {
    options = parse_options(args, path !== undefined);
  } catch (error) {
    console.error(usage + "\n" + String(error));
    return 2;
  }
  let result;
  try {
    result = await execute(options, path);
  } catch (error) {
    result = { ok: false, error: { type: error instanceof Error ? error.name : "Error", message: String(error) } };
  }
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (import.meta.main && !print_version()) process.exitCode = await main();
