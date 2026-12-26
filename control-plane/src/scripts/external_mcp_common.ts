import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, normalize } from "node:path";
import { parse } from "smol-toml";
import { isObject, sha256, type Payload } from "../common.js";
import { McpStdioClient } from "./mcp_stdio_client.js";

export const REPO_ROOT = join(import.meta.dirname, "../..");
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 18891;
export const DEFAULT_PROTOCOL_VERSION = "2025-01-10";
export const TERMINAL_COMMAND_STATUSES = new Set(["completed", "failed", "timed_out", "cancelled", "canceled"]);

export function work_paths(root = REPO_ROOT) {
  const work_dir = join(root, "work", "external_mcp_client");
  return {
    work_dir, state: join(work_dir, "state.json"), log: join(work_dir, "client.log"),
    stderr: join(work_dir, "mcp.stderr.log"),
  };
}

export function utc_now(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, "+00:00");
}

export function append_log(path: string, message: string, fields: Payload = {}): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, JSON.stringify({ ts: utc_now(), message, ...fields }) + "\n", { mode: 0o600 });
}

export function current_git_commit(root = REPO_ROOT): string | null {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, timeout: 5000, encoding: "utf8", windowsHide: true });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

export function local_mcp_entry_env(root = REPO_ROOT, server_name = "codex-control-plane-mcp"): NodeJS.ProcessEnv {
  let config;
  try {
    config = parse(readFileSync(join(root, ".codex", "config.toml"), "utf8"));
  } catch (error) {
    if (isObject(error) && error.code && error.code !== "ENOENT") throw error;
    return {};
  }
  const servers: unknown = config.mcp_servers;
  if (!isObject(servers)) return {};
  const env = servers[server_name]?.env;
  if (!isObject(env)) return {};
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
}

export function default_mcp_env({ execution_mode = "client", allowed_roots, cwd = REPO_ROOT }: {
  execution_mode?: string; allowed_roots?: string[] | null; cwd?: string;
} = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...local_mcp_entry_env(cwd), CODEX_MCP_EXECUTION_MODE: execution_mode };
  if (allowed_roots?.length) env.CODEX_ALLOWED_ROOTS = allowed_roots.filter(root => root.trim()).map(root => normalize(root)).join(";");
  return env;
}

export function tool_surface_hash(tools: Payload[]): string {
  return sha256(JSON.stringify(tools.map(tool => String(tool.name || "")).sort()));
}

export function load_state(root = REPO_ROOT): Payload | null {
  try {
    const value: unknown = JSON.parse(readFileSync(work_paths(root).state, "utf8"));
    return isObject(value) ? value : null;
  } catch (error) {
    if (error instanceof SyntaxError || (isObject(error) && error.code === "ENOENT")) return null;
    throw error;
  }
}

export function save_state(state: Payload, root = REPO_ROOT): void {
  const paths = work_paths(root);
  mkdirSync(paths.work_dir, { recursive: true, mode: 0o700 });
  const tmp = paths.state + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, paths.state);
}

export function make_control_token(): string {
  return randomBytes(32).toString("base64url");
}

export function integer_option(value: string | number, name: string, min = 1, max = 2_147_483): number {
  const n = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  }
  return n;
}

export function execution_options(values: { "execution-mode"?: string; "timeout-seconds"?: string }) {
  const execution_mode = values["execution-mode"] ?? "client";
  if (!["inline", "client", "worker", "observe"].includes(execution_mode)) {
    throw new Error("--execution-mode must be inline, client, worker or observe.");
  }
  return { execution_mode, timeout_seconds: integer_option(values["timeout-seconds"] ?? 90, "--timeout-seconds") };
}

export interface ProcessOptions {
  cwd?: string;
  server_path?: string;
  timeout_seconds?: number;
  execution_mode?: string;
  allowed_roots?: string[] | null;
}

export class McpProcessClient extends McpStdioClient {
  readonly started_at = utc_now();
  readonly execution_mode: string;
  readonly allowed_roots: string[] | null;

  constructor({ cwd = REPO_ROOT, server_path, timeout_seconds = 60, execution_mode = "client", allowed_roots = null }: ProcessOptions = {}) {
    const paths = work_paths(cwd);
    mkdirSync(paths.work_dir, { recursive: true, mode: 0o700 });
    super({ cwd, timeout_seconds, server_path, stderr_log: paths.stderr, env: default_mcp_env({ cwd, execution_mode, allowed_roots }) });
    this.execution_mode = execution_mode;
    this.allowed_roots = allowed_roots;
  }

  initialize() { return this.request("initialize", { protocolVersion: DEFAULT_PROTOCOL_VERSION }); }
  tools_list() { return this.request("tools/list"); }
  status(): Payload {
    return {
      pid: this.process.pid ?? null, returnCode: this.process.exitCode, startedAt: this.started_at,
      executionMode: this.execution_mode, allowedRoots: this.allowed_roots,
    };
  }
}

export type Endpoint = "/status" | "/restart-mcp" | "/tools/list" | "/tools/call" | "/stop";

export async function post_daemon(path: Endpoint, payload: Payload = {}, { timeout_seconds = 60, root = REPO_ROOT } = {}): Promise<Payload> {
  const state = load_state(root);
  if (!state) throw new Error("external MCP daemon state file was not found.");
  const port = integer_option(state.port || DEFAULT_PORT, "port", 1, 65535);
  if (typeof state.controlToken !== "string" || !state.controlToken) throw new Error("external MCP daemon control token missing.");
  // Never forward the local control token to a host from state, a redirect or a proxy.
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request({
      host: DEFAULT_HOST, port, path, agent: false, method: "POST", signal: AbortSignal.timeout(timeout_seconds * 1000),
      headers: {
        "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body),
        "X-MCP-Client-Token": state.controlToken,
      },
    }, response => {
      response.setEncoding("utf8");
      let text = "";
      response.on("data", chunk => { text += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode !== 200) return reject(new Error(`External MCP daemon request failed: HTTP ${response.statusCode}`));
        let data: unknown;
        try { data = JSON.parse(text); } catch { /* Handle malformed responses below. */ }
        if (!isObject(data)) return reject(new Error("Invalid external MCP daemon response."));
        resolve(data);
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
