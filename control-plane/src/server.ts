#!/usr/bin/env node
import { print_version } from "./build.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { VERSION, isObject, type Payload } from "./common.js";
import { call_tool_result } from "./protocol.js";
import { is_sqlite_busy, sqlite_busy_details } from "./storage_database.js";
import { SERVER_NAME, tools_list_payload } from "./tool_schemas.js";

const SERVER_INFO = { name: SERVER_NAME, version: VERSION };

interface McpService {
  call(name: string, args: Payload): Promise<unknown>;
  close(): Promise<void>;
}

async function load_client_instructions(): Promise<string> {
  const path = process.env.CODEX_MCP_INSTRUCTIONS_FILE || join(homedir(), ".codex-control-plane", "instructions.md");
  try {
    const bytes = await readFile(path);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  } catch {
    // Optional local instructions: missing, unreadable or invalid UTF-8.
    return "";
  }
}

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data: Payload = {}) {
    super(message);
  }

  response(id: unknown) {
    const { code, message, data } = this;
    return { jsonrpc: "2.0", id, error: { code, message, data } };
  }
}

export class StdioMcpServer {
  readonly service: McpService | RpcError;

  constructor(service: McpService | (() => McpService)) {
    try {
      this.service = typeof service === "function" ? service() : service;
    } catch (error) {
      if (!is_sqlite_busy(error)) throw error;
      // Reply to initialize with its actual request ID before closing. The
      // client can distinguish contention from EOF and reconnect after unlock.
      this.service = new RpcError(-32010, "MCP state DB is busy.", sqlite_busy_details(error));
    }
  }

  async run(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
    const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
    try {
      // Requests are ordered. Await the final request even if the client has
      // already closed stdin; operations may be committing to the state DB.
      for await (const line of lines) {
        const response = await this.handle_line(line);
        if (response) {
          await write_frame(output, response);
          if (this.service instanceof RpcError) break;
        }
      }
    } finally {
      lines.close();
      if (!(this.service instanceof RpcError)) await this.service.close();
    }
  }

  async handle_line(line: string): Promise<Payload | null> {
    if (!line.trim()) return null;
    let message: unknown;
    try {
      message = JSON.parse(line.replace(/^\uFEFF+/, ""));
    } catch {
      // V8's syntax errors can quote the request, including private arguments.
      return new RpcError(-32700, "Parse error", { message: "Invalid JSON" }).response(null);
    }
    if (!isObject(message)) return new RpcError(-32600, "Invalid Request").response(null);
    if (!Object.hasOwn(message, "id")) return null; // Notifications never dispatch tools.
    const { id, method, params } = message;
    try {
      if (params != null && !isObject(params)) throw new RpcError(-32602, "params must be an object");
      const result = await this.handle_request(String(method || ""), params ?? {});
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (error instanceof RpcError) return error.response(id);
      const message = error instanceof Error ? error.message : String(error);
      return new RpcError(-32603, "Internal error", { message }).response(id);
    }
  }

  async handle_request(method: string, params: Payload = {}): Promise<Payload> {
    if (this.service instanceof RpcError) throw this.service;
    switch (method) {
      case "initialize": {
        const instructions = await load_client_instructions();
        return {
          protocolVersion: params.protocolVersion || "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          ...(instructions && { instructions }),
        };
      }
      case "tools/list":
        return tools_list_payload();
      case "tools/call": {
        const { name, arguments: args } = params;
        if (typeof name !== "string" || !name.trim()) throw new RpcError(-32602, "params.name must be a non-empty string");
        if (args != null && !isObject(args)) throw new RpcError(-32602, "params.arguments must be an object");
        return call_tool_result(await this.service.call(name.trim(), args ?? {}));
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }
}

function write_frame(output: Writable, response: Payload): Promise<void> {
  return new Promise((resolve, reject) => {
    // A broken pipe can signal an error even for writes below the high-water
    // mark. Wait for the write callback and handle the accompanying event.
    output.once("error", reject);
    output.write(JSON.stringify(response) + "\n", error => {
      if (error) return reject(error);
      output.off("error", reject);
      resolve();
    });
  });
}

if (import.meta.main && !print_version()) {
  const { configure_logging } = await import("./logging_utils.js");
  const { ToolService } = await import("./tools.js");
  configure_logging(join(import.meta.dirname, ".."));
  await new StdioMcpServer(() => new ToolService()).run();
}
