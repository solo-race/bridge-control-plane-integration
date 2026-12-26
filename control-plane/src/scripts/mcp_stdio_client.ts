import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isObject, type Payload } from "../common.js";

interface Request {
  resolve: (payload: Payload) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Development client for exercising the built server over its public transport. */
export class McpStdioClient {
  readonly process: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Request>();
  private readonly closed: Promise<void>;
  private nextId = 1;
  private failure?: Error;

  constructor(private readonly options: {
    cwd: string;
    timeout_seconds: number;
    env?: NodeJS.ProcessEnv;
    stderr_log?: string;
    server_path?: string;
  }) {
    const child = this.process = spawn(process.execPath, [options.server_path ?? join(import.meta.dirname, "..", "server.js")], {
      cwd: options.cwd, env: options.env, windowsHide: true, stdio: "pipe",
    });
    this.closed = new Promise(resolve => child.once("close", () => resolve()));
    child.on("error", error => this.fail(error));
    child.stdin.on("error", error => this.fail(error));
    child.stdout.on("error", error => this.fail(error));
    child.stderr.on("data", chunk => {
      if (options.stderr_log) {
        try { appendFileSync(options.stderr_log, chunk, { mode: 0o600 }); }
        catch { /* Diagnostics must not interrupt the protocol. */ }
      }
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", error => this.fail(error));
    lines.on("line", line => {
      let frame: unknown;
      try { frame = JSON.parse(line); }
      catch { this.fail(new Error("MCP stdout contained non-JSON data.")); return; }
      if (!isObject(frame)) return;
      const request = this.pending.get(frame.id);
      if (!request) return;
      this.pending.delete(frame.id);
      clearTimeout(request.timer);
      request.resolve(frame);
    });
    lines.on("close", () => this.fail(new Error("MCP subprocess stdout closed.")));
  }

  private fail(error: Error) {
    this.failure ??= error;
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(this.failure);
    }
    this.pending.clear();
  }

  async request(method: string, params: Payload = {}, { timeout_seconds = this.options.timeout_seconds } = {}): Promise<Payload> {
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("MCP request timed out: " + method));
      }, timeout_seconds * 1000);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(frame);
    });
  }

  async tool(name: string, args: Payload = {}, options?: { timeout_seconds?: number }): Promise<Payload> {
    const frame = await this.request("tools/call", { name, arguments: args }, options);
    if (frame.error) throw new Error(`JSON-RPC error for tool ${name}: ${JSON.stringify(frame.error)}`);
    return { ...frame.result?.structuredContent, _mcpIsError: Boolean(frame.result?.isError) };
  }

  async close(): Promise<void> {
    this.process.stdin.end();
    const kill = setTimeout(() => this.process.kill("SIGKILL"), 10_000);
    await this.closed;
    clearTimeout(kill);
  }
}
