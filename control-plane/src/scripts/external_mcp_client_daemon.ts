import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { parseArgs } from "node:util";
import { isObject, type Payload } from "../common.js";
import {
  DEFAULT_HOST, DEFAULT_PORT, REPO_ROOT, McpProcessClient, append_log, current_git_commit, execution_options,
  integer_option, make_control_token, save_state, tool_surface_hash, utc_now, work_paths, type ProcessOptions,
} from "./external_mcp_common.js";

interface DaemonOptions extends ProcessOptions {
  host?: string;
  port?: number;
}

export class ExternalMcpDaemon {
  private readonly server = createServer((req, res) => void this.handle(req, res));
  private readonly token = make_control_token();
  private readonly started_at = utc_now();
  private readonly root: string;
  private readonly log: string;
  private mcp: McpProcessClient | null = null;
  private tools: Payload[] = [];
  private port: number;
  private queue: Promise<void> = Promise.resolve();
  private stopping = false;

  constructor(private readonly options: DaemonOptions) {
    if (options.host && ![DEFAULT_HOST, "localhost"].includes(options.host)) throw new Error("Only loopback access is allowed.");
    this.port = options.port ?? DEFAULT_PORT;
    this.root = options.cwd ?? REPO_ROOT;
    this.log = work_paths(this.root).log;
  }

  // The old threaded daemon held a lock for each complete request. In
  // particular a restart must not kill a subprocess while a tool is running.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async start(): Promise<void> {
    // Acquire the socket before publishing state so that a second launch on
    // an occupied port cannot replace the running daemon's token.
    this.server.listen(this.port, DEFAULT_HOST);
    await once(this.server, "listening");
    const address = this.server.address();
    if (address && typeof address !== "string") this.port = address.port;
    try {
      await this.serial(() => this.restart_mcp("daemon_start"));
      append_log(this.log, "daemon_started", { host: DEFAULT_HOST, port: this.port, executionMode: this.options.execution_mode ?? "client" });
    } catch (error) {
      this.server.close();
      await this.mcp?.close();
      throw error;
    }
  }

  private write_state() {
    const daemon = {
      host: DEFAULT_HOST, port: this.port, startedAt: this.started_at, executionMode: this.options.execution_mode ?? "client",
      allowedRoots: this.options.allowed_roots ?? null, gitCommit: current_git_commit(this.root),
    };
    const status = { mcp: this.mcp?.status() ?? null, toolCount: this.tools.length, toolSurfaceHash: tool_surface_hash(this.tools) };
    save_state({
      pid: process.pid, daemonPid: process.pid, controlToken: this.token, repoRoot: this.root, ...daemon, ...status,
    }, this.root);
    return { ok: true, daemon, ...status };
  }

  private async restart_mcp(reason: string): Promise<Payload> {
    const before = this.mcp?.status() ?? null;
    await this.mcp?.close();
    this.mcp = new McpProcessClient(this.options);
    try {
      const initialized = await this.mcp.initialize();
      const { toolCount, toolSurfaceHash } = await this.tools_list();
      const after = this.mcp.status();
      append_log(this.log, "mcp_restarted", { reason, before, after });
      return { ok: true, reason, before, after, initialize: initialized.result?.serverInfo ?? null, toolCount, toolSurfaceHash };
    } catch (error) {
      await this.mcp.close();
      this.mcp = null;
      this.tools = [];
      throw error;
    }
  }

  private async tools_list(): Promise<Payload> {
    if (!this.mcp) throw new Error("MCP subprocess is not running.");
    const response = await this.mcp.tools_list();
    this.tools = response.result?.tools ?? [];
    const { toolCount, toolSurfaceHash } = this.write_state();
    return { ok: true, toolCount, toolSurfaceHash, tools: this.tools };
  }

  private async tool_call(payload: Payload): Promise<Payload> {
    const { name, arguments: args, timeout_seconds } = payload;
    if (typeof name !== "string" || !name) throw new Error("tool_call requires name.");
    if (args != null && !isObject(args)) throw new Error("tool_call arguments must be an object.");
    if (!this.mcp) throw new Error("MCP subprocess is not running.");
    const startedAt = utc_now();
    const result = await this.mcp.tool(name, args ?? {}, {
      timeout_seconds: timeout_seconds == null ? undefined : integer_option(timeout_seconds, "timeout_seconds"),
    });
    append_log(this.log, "tool_call", { tool: name, startedAt, isError: result._mcpIsError });
    return { ok: true, tool: name, result };
  }

  private async shutdown(): Promise<Payload> {
    if (!this.stopping) {
      this.stopping = true;
      this.server.close();
      await this.mcp?.close();
      this.mcp = null;
      this.write_state();
      append_log(this.log, "daemon_stop_requested");
    }
    return { ok: true, stopping: true };
  }

  stop() { return this.serial(() => this.shutdown()); }

  private async dispatch(path: string | undefined, payload: Payload): Promise<Payload> {
    if (this.stopping) throw new Error("Daemon is stopping.");
    switch (path) {
      case "/status": return this.write_state();
      case "/restart-mcp": return this.restart_mcp(String(payload.reason || "client_request"));
      case "/tools/list": return this.tools_list();
      case "/tools/call": return this.tool_call(payload);
      case "/stop": return this.shutdown();
      default: throw new Error("unknown endpoint: " + path);
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const supplied = req.headers["x-mcp-client-token"];
    if (typeof supplied !== "string") return false;
    const bytes = Buffer.from(supplied);
    return bytes.length === this.token.length && timingSafeEqual(bytes, Buffer.from(this.token));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, data: Payload) => {
      const body = JSON.stringify(data, null, 2);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
      append_log(this.log, "http_request", { client: req.socket.remoteAddress, line: `${req.method} ${req.url} ${status}` });
    };
    if (!this.authorized(req)) return send(401, { ok: false, error: "unauthorized" });
    if (req.method !== "POST") return send(405, { ok: false, error: "POST required" });
    try {
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload: unknown = JSON.parse(body || "{}");
      if (!isObject(payload)) throw new Error("request payload must be an object.");
      const result = await this.serial(() => this.dispatch(req.url, payload));
      send(200, result);
    } catch (error) {
      const type = error instanceof Error ? error.name : "Error";
      const message = error instanceof SyntaxError ? "Invalid JSON" : error instanceof Error ? error.message : String(error);
      append_log(this.log, "handler_error", { path: req.url, error: type });
      send(500, { ok: false, error: { type, message } });
    }
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({ args: argv, options: {
    host: { type: "string" }, port: { type: "string" }, "allowed-root": { type: "string", multiple: true },
    "execution-mode": { type: "string" }, "timeout-seconds": { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("External MCP daemon [--host 127.0.0.1] [--port PORT] [--execution-mode MODE] [--timeout-seconds N] [--allowed-root DIR]...");
    return;
  }
  const daemon = new ExternalMcpDaemon({
    ...execution_options(values), host: values.host, port: integer_option(values.port ?? DEFAULT_PORT, "--port", 0, 65535),
    allowed_roots: values["allowed-root"] ?? null,
  });
  await daemon.start();
  process.once("SIGTERM", () => void daemon.stop());
  process.once("SIGINT", () => void daemon.stop());
}

if (import.meta.main) await main();
