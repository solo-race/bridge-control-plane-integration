import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION, type Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { invalid_argument } from "../src/errors.js";
import { StdioMcpServer } from "../src/server.js";
import { codex_get_agent_contract } from "../src/tool_schemas.js";
import { ToolService } from "../src/tools.js";

function server() {
  const service = {
    call: vi.fn(async (name: string, args: Payload) => {
      if (name === "codex_get_agent_contract") return codex_get_agent_contract(args);
      if (name === "echo") return { args };
      if (name === "bug") throw new Error("unexpected failure");
      return invalid_argument("Unknown tool", { name }).to_dict();
    }),
    close: vi.fn(async () => {}),
  };
  return { mcp: new StdioMcpServer(service), service };
}

describe("MCP initialization", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reports a blocked first migration as a typed initialize error and reconnects after unlock", async () => {
    const home = await mkdtemp(join(tmpdir(), "plane-init-"));
    const config = new ServerConfig({ state_db_path: join(home, "state.db"), execution_mode: "client" });
    const start = () => new StdioMcpServer(() => new ToolService(config));
    const initialize = '{"jsonrpc":"2.0","id":"boot","method":"initialize"}\n';
    const frames: Payload[] = [];
    const output = new Writable({ write(chunk, _, done) { frames.push(JSON.parse(chunk.toString())); done(); } });
    try {
      const writer = new DatabaseSync(config.state_db_path);
      try {
        writer.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
        const began = performance.now();
        await start().run(Readable.from([initialize, initialize]), output);
        expect(performance.now() - began).toBeLessThan(2_000);
        expect(frames).toHaveLength(1);
        expect(frames[0]).toMatchObject({
          id: "boot", error: { code: -32010, data: {
            category: "sqlite_busy", lockWaitMs: expect.any(Number), retryCount: expect.any(Number),
          } },
        });
        expect(JSON.stringify(frames[0])).not.toContain("state.db");
      } finally {
        writer.close();
      }
      await start().run(Readable.from([initialize]), output);
      expect(frames[1]).toMatchObject({ id: "boot", result: { serverInfo: { version: VERSION } } });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reads optional instructions from home and honors explicit overrides", async () => {
    const home = await mkdtemp(join(tmpdir(), "plane-mcp-"));
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("CODEX_MCP_INSTRUCTIONS_FILE", undefined);
      const { mcp } = server();
      const defaults = {
        protocolVersion: "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "codex-control-plane-mcp", version: VERSION },
      };
      expect(await mcp.handle_request("initialize")).toEqual(defaults);
      const dir = join(home, ".codex-control-plane");
      await mkdir(dir);
      const defaultFile = join(dir, "instructions.md");
      const override = join(home, "custom.md");
      const invalid = Buffer.from([0x61, 0xff]);
      await writeFile(defaultFile, invalid);
      expect(await mcp.handle_request("initialize")).toEqual(defaults);
      await writeFile(defaultFile, "  Default rules.\n");
      expect(await mcp.handle_request("initialize")).toEqual({ ...defaults, instructions: "Default rules." });
      vi.stubEnv("CODEX_MCP_INSTRUCTIONS_FILE", override);
      expect(await mcp.handle_request("initialize")).toEqual(defaults);
      for (const value of ["   \n", invalid]) {
        await writeFile(override, value);
        expect(await mcp.handle_request("initialize")).toEqual(defaults);
      }
      await writeFile(override, "  Poll first. ✓\n");
      expect(await mcp.handle_request("initialize", { protocolVersion: "2025-01-10" })).toEqual({
        ...defaults, protocolVersion: "2025-01-10", instructions: "Poll first. ✓",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("MCP stdio", () => {
  it("orders complete JSON frames across split UTF-8, CRLF, EOF and output backpressure", async () => {
    const { mcp, service } = server();
    const request = (id: number | string, name: string, args?: Payload) =>
      JSON.stringify({ id, method: "tools/call", params: { name, arguments: args } });
    const input = Buffer.from([
      '\ufeff{"jsonrpc":"2.0","id":0,"method":"initialize"}',
      '{"method":"notifications/initialized"}', "   ",
      '{"method":"tools/call","params":{"name":"do-not-execute"}}',
      '{"id":"list","method":"tools/list"}',
      request(2, "codex_get_agent_contract"),
      request("echo", " echo ", { text: "α\n🌏" }),
      request(4, "unknown"),
    ].join("\r\n"));
    const split = input.indexOf("🌏") + 1;
    const frames: Payload[] = [];
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, done) {
        const frame = chunk.toString();
        expect(frame.split("\n")).toHaveLength(2);
        expect(frame.endsWith("\n")).toBe(true);
        frames.push(JSON.parse(frame));
        setImmediate(done);
      },
    });
    await mcp.run(Readable.from([input.subarray(0, split), input.subarray(split)]), output);
    expect(frames.map(frame => frame.id)).toEqual([0, "list", 2, "echo", 4]);
    expect(frames.every(frame => frame.jsonrpc === "2.0")).toBe(true);
    expect(frames[1].result.codexMcpGuide).toEqual(frames[2].result.structuredContent.agentContract);
    expect(frames[3].result.structuredContent).toEqual({ ok: true, args: { text: "α\n🌏" } });
    expect(frames[4].result).toMatchObject({
      isError: true, structuredContent: { ok: false, error: { code: "INVALID_ARGUMENT" } },
    });
    expect(service.call.mock.calls).toEqual([
      ["codex_get_agent_contract", {}], ["echo", { text: "α\n🌏" }], ["unknown", {}],
    ]);
    expect(service.close).toHaveBeenCalledOnce();
    expect(service.close).toHaveBeenCalledAfter(service.call);
  });

  it("returns RPC errors rather than dispatching malformed calls, then keeps reading", async () => {
    const { mcp, service } = server();
    const badJson = await mcp.handle_line("private-argument");
    expect(badJson).toMatchObject({ id: null, error: { code: -32700, message: "Parse error" } });
    expect(JSON.stringify(badJson)).not.toContain("private-argument");
    expect(await mcp.handle_line("null")).toMatchObject({ id: null, error: { code: -32600 } });
    const call = (params: unknown) => mcp.handle_line(JSON.stringify({ id: 7, method: "tools/call", params }));
    for (const params of [123, {}, { name: " " }, { name: 1 }, { name: "echo", arguments: [] }]) {
      expect(await call(params)).toMatchObject({ id: 7, error: { code: -32602 } });
    }
    expect(await mcp.handle_line('{"id":null,"method":"missing"}')).toEqual({
      jsonrpc: "2.0", id: null, error: { code: -32601, message: "Method not found: missing", data: {} },
    });
    expect(service.call).not.toHaveBeenCalled();
    expect(await call({ name: "bug" })).toMatchObject({ id: 7, error: { code: -32603, message: "Internal error" } });
    expect(await call({ name: "echo" })).toMatchObject({ id: 7, result: { structuredContent: { args: {} } } });
  });

  it("closes the service when a client disconnects during the response", async () => {
    const { mcp, service } = server();
    const input = Readable.from(['{"id":1,"method":"missing"}\n']);
    const output = new Writable({
      write(_chunk, _encoding, done) {
        done(new Error("broken pipe"));
      },
    });
    await expect(mcp.run(input, output)).rejects.toThrow("broken pipe");
    expect(service.close).toHaveBeenCalledOnce();
  });
});
