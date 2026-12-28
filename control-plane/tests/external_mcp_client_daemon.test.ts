import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  DEFAULT_HOST, default_mcp_env, load_state, local_mcp_entry_env, post_daemon, save_state,
  tool_surface_hash, work_paths, type Endpoint,
} from "../src/scripts/external_mcp_common.js";
import { ExternalMcpDaemon } from "../src/scripts/external_mcp_client_daemon.js";
import { load_json_arg, main } from "../src/scripts/external_mcp_client.js";

function temp() {
  const root = mkdtempSync(join(tmpdir(), "plane-external-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

async function fixture() {
  const root = temp();
  const server_path = join(root, "mcp.mjs");
  writeFileSync(server_path, `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({input: process.stdin})) {
      const { id, method, params } = JSON.parse(line);
      if (params.name === "slow") await new Promise(resolve => setTimeout(resolve, 100));
      const result = method === "initialize" ? { serverInfo: { name: "fixture" } }
        : method === "tools/list" ? { tools: [{name: "slow"}, {name: "call"}] }
        : { isError: params.name === "fail",
            structuredContent: { args: params.arguments, mode: process.env.CODEX_MCP_EXECUTION_MODE, pid: process.pid } };
      console.log(JSON.stringify({ id, result }));
    }
  `);
  const daemon = new ExternalMcpDaemon({ cwd: root, server_path, port: 0, execution_mode: "observe", timeout_seconds: 5 });
  await daemon.start();
  onTestFinished(async () => { await daemon.stop(); });
  const state = load_state(root)!;
  return {
    root, state, server_path,
    post: (path: Endpoint, payload = {}) => post_daemon(path, payload, { root, timeout_seconds: 5 }),
    url: `http://${DEFAULT_HOST}:${state.port}`,
  };
}

it("reads only the named local MCP environment and applies explicit roots and execution mode last", async () => {
  const root = temp();
  const dir = join(root, ".codex");
  expect(local_mcp_entry_env(root)).toEqual({});
  mkdirSync(dir);
  writeFileSync(join(dir, "config.toml"), "invalid = [[");
  expect(local_mcp_entry_env(root)).toEqual({});
  writeFileSync(join(dir, "config.toml"), `
    [mcp_servers.other.env]
    OTHER = "ignored"
    [mcp_servers."codex-control-plane-mcp".env]
    CODEX_MCP_EXECUTION_MODE = "inline"
    CODEX_ALLOWED_ROOTS = "old"
    TEST_NUM = 7
  `);
  expect(local_mcp_entry_env(root)).toEqual({ CODEX_MCP_EXECUTION_MODE: "inline", CODEX_ALLOWED_ROOTS: "old", TEST_NUM: "7" });
  const env = default_mcp_env({ cwd: root, allowed_roots: ["one", "", "two"], execution_mode: "observe" });
  expect(env.CODEX_ALLOWED_ROOTS).toBe("one;two");
  expect(env.CODEX_MCP_EXECUTION_MODE).toBe("observe");
  await expect(post_daemon("/status", {}, { root })).rejects.toThrow("not found");
});

it("restricts access to loopback and refuses requests without the local token", async () => {
  expect(() => new ExternalMcpDaemon({ host: "0.0.0.0" })).toThrow("loopback");
  const { state, root, post, url } = await fixture();
  expect(state.controlToken).toHaveLength(43);
  if (process.platform !== "win32") expect(statSync(work_paths(root).state).mode & 0o777).toBe(0o600);
  for (const token of ["", "x".repeat(43)]) {
    const response = await fetch(url + "/stop", { method: "POST", headers: { "X-MCP-Client-Token": token } });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
  }
  save_state({ ...state, host: "invalid.invalid" }, root);
  expect(await post("/status")).toMatchObject({ daemon: { host: DEFAULT_HOST }, mcp: { pid: state.mcp.pid } });
  const bad = await fetch(url + "/tools/call", {
    method: "POST", headers: { "X-MCP-Client-Token": state.controlToken }, body: "[]",
  });
  expect(bad.status).toBe(500);
  await expect(post("/tools/call", { arguments: 42, name: "test" })).rejects.toThrow("HTTP 500");
  expect(JSON.stringify(await post("/status"))).not.toContain(state.controlToken);
  expect(readFileSync(work_paths(root).log, "utf8")).not.toContain(state.controlToken);
});

it("serializes tools and restarts, refreshes state, logs metadata only and stops its child", async () => {
  const { state, root, post } = await fixture();
  const tools = await post("/tools/list");
  expect(tools).toMatchObject({ ok: true, toolCount: 2, toolSurfaceHash: tool_surface_hash([{ name: "call" }, { name: "slow" }]) });
  const [result, restarted] = await Promise.all([
    post("/tools/call", { name: "slow", arguments: { value: "private request text" } }),
    post("/restart-mcp", { reason: "test" }),
  ]);
  expect(result).toMatchObject({ tool: "slow", result: { _mcpIsError: false, mode: "observe", pid: state.mcp.pid } });
  expect(restarted).toMatchObject({ before: { pid: state.mcp.pid }, initialize: { name: "fixture" }, reason: "test" });
  expect(restarted.after.pid).not.toBe(state.mcp.pid);
  expect(load_state(root)!.mcp.pid).toBe(restarted.after.pid);
  expect(await post("/tools/call", { name: "fail" })).toMatchObject({ result: { _mcpIsError: true, args: {} } });
  expect(await post("/stop")).toEqual({ ok: true, stopping: true });
  expect(load_state(root)!.mcp).toBeNull();
  expect(readFileSync(work_paths(root).log, "utf8")).not.toContain("private request text");
});

it("does not clobber an active daemon on an occupied port", async () => {
  const { root, state, server_path, post } = await fixture();
  const rival = new ExternalMcpDaemon({ cwd: root, server_path, port: state.port });
  await expect(rival.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
  expect((await post("/status")).mcp.pid).toBe(state.mcp.pid);
});

it("accepts inline JSON and @files, validates commands and never falls back to a live scenario", async () => {
  const cwd = temp();
  const path = join(cwd, "args.json");
  writeFileSync(path, '{"message":"héllo"}');
  expect(load_json_arg()).toEqual({});
  expect(load_json_arg("@" + path)).toEqual({ message: "héllo" });
  expect(() => load_json_arg("[]")).toThrow("must be an object");
  for (const args of [
    [], ["unknown"], ["smoke", "--force"], ["call"], ["call", "--json", "not-json", "tool"],
    ["run-live-test", "--scenario", "no-such-test"], ["run-live-test", "--poll-interval-seconds", "0"],
    ["daemon-start", "--port", "65536"], ["smoke", "--execution-mode", "invalid"], ["smoke", "--timeout-seconds", "-1"],
  ]) await expect(main(args, { cwd })).rejects.toThrow();
  expect(load_state(cwd)).toBeNull();
});

it("routes CLI smoke, tool calls, compact listing and authenticated daemon lifecycle", async () => {
  const { root: cwd, state, server_path } = await fixture();
  const cli = (...args: string[]) => main(args, { cwd, server_path });
  expect(await cli("smoke")).toMatchObject({ mode: "oneshot", initialize: { name: "fixture" }, toolCount: 2 });
  expect(await cli("--execution-mode", "worker", "call", "test", "--json", '{"v":1}'))
    .toMatchObject({ result: { mode: "worker", args: { v: 1 } } });
  expect(await cli("daemon-status")).toMatchObject({ ok: true, mcp: { pid: state.mcp.pid } });
  expect(await cli("daemon-start")).toMatchObject({ alreadyRunning: true, status: { mcp: { pid: state.mcp.pid } } });
  expect(await cli("tools-list", "--compact")).toEqual({
    ok: true, toolNames: ["slow", "call"], toolCount: 2, toolSurfaceHash: state.toolSurfaceHash,
  });
  expect(await cli("call", "test", "--daemon")).toMatchObject({ result: { pid: state.mcp.pid, mode: "observe" } });
  expect(await cli("daemon-restart-mcp")).toMatchObject({ reason: "manual_restart", before: { pid: state.mcp.pid } });
  expect(await cli("daemon-stop")).toEqual({ ok: true, stopping: true });
});
