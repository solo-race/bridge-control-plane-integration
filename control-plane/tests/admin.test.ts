import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "../src/admin.js";
import type { Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { config_fingerprint } from "../src/diagnostic_payloads.js";

let home: string;
let root: string;
let path: string;
let command: string;

function bridge(executable?: string) {
  writeFileSync(path, JSON.stringify({
    repos: [{ repo_id: "app", root, writes: { enabled: true } }],
    delegation_runner: { enabled: true, repos: ["app"], ...(executable && { control_plane: { executable } }) },
  }));
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "plane-admin-")));
  root = join(home, "approved");
  path = join(home, "bridge config.json");
  command = join(home, "installed server");
  mkdirSync(root);
  bridge(command);
  for (const key of Object.keys(process.env)) {
    if (/^(CODEX_|DEEPSEEK_|ROLLING_SUMMARY_)/.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
  vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", path);
  vi.stubEnv("CODEX_ALLOWED_ROOTS", join(home, "other"));
  vi.stubEnv("CODEX_PROJECTS_ROOT", join(home, "other"));
  vi.stubEnv("CODEX_MCP_EXECUTION_MODE", "worker");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function invoke(args: string[], expected = 0): Payload {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const code = main(args);
  const output = String(log.mock.calls.at(-1)?.[0]);
  log.mockRestore();
  expect(code, output).toBe(expected);
  return JSON.parse(output);
}

test("Bridge configuration never freezes grants or inherits ambient project overrides", () => {
  const worker = ServerConfig.load();
  const printed = invoke(["print-config"]).mcpClientConfig;
  const initialized = invoke(["init", "--skip-hooks", "--skip-smoke"]);
  expect(initialized).toMatchObject({ mcpClientConfig: printed, stateDb: worker.state_db_path });
  const entry = printed.mcpServers["codex-control-plane-mcp"];
  expect(entry.command).toBe(command);
  expect(entry.env).toEqual({
    CODEX_WORKSPACE_BRIDGE_CONFIG: path, CODEX_HOME: join(home, ".codex"), CODEX_MCP_EXECUTION_MODE: "client",
    CODEX_MCP_STATE_DB: worker.state_db_path,
  });
  for (const key of Object.keys(process.env)) if (key.startsWith("CODEX_")) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries<string>(entry.env)) vi.stubEnv(key, value);
  const client = ServerConfig.load();
  expect(client.execution_mode).toBe("client");
  expect(client.bound_projects).toEqual({ app: root });
  expect(config_fingerprint(client)).toBe(config_fingerprint(worker));
  rmSync(path);
  expect(() => ServerConfig.load()).toThrow(/ENOENT/);
  expect(invoke(["print-config"], 1)).toMatchObject({ ok: false });
});

test("init uses the selected Node server and hooks share state with doctor", () => {
  const state = join(home, "explicit.sqlite");
  const executable = command + ".mjs";
  vi.stubEnv("CODEX_MCP_STATE_DB", state);
  bridge(executable);
  writeFileSync(executable, `
    import { readFileSync } from "node:fs";
    const request = JSON.parse(readFileSync(0, "utf8"));
    const env = process.env;
    if (request.method !== "initialize" || env.CODEX_MCP_EXECUTION_MODE !== "client" ||
        env.CODEX_MCP_STATE_DB !== ${JSON.stringify(state)}) process.exit(1);
    console.log(JSON.stringify({ result: { serverInfo: { name: "codex-control-plane-mcp" } } }));
  `);
  const initialized = invoke(["init"]);
  expect(initialized).toMatchObject({
    hooks: { stateDb: state, installed: true }, protocolSmoke: { ok: true, returnCode: 0 },
    mcpClientConfig: { mcpServers: { "codex-control-plane-mcp": { command: process.execPath, args: [executable] } } },
  });
  expect(invoke(["doctor", "--skip-smoke"])).toMatchObject({
    status: { stateDb: state }, hooks: { doctor: { dbWritable: true, allEventsInstalled: true } },
    protocolSmoke: { skipped: true },
  });
  writeFileSync(executable, 'console.log(JSON.stringify({result:{serverInfo:{name:"wrong"}}}));');
  expect(invoke(["doctor"], 1)).toMatchObject({ ok: false, protocolSmoke: { ok: false, returnCode: 0 } });
});

test("installed fallback is independent of cwd and propagates only selected runtime variables", () => {
  bridge();
  vi.stubEnv("CODEX_MCP_DEFAULT_SANDBOX", "workspace-write");
  vi.stubEnv("CODEX_MCP_ALLOWED_SANDBOXES", "workspace-write");
  vi.stubEnv("CODEX_MCP_ALLOWED_APPROVAL_POLICIES", "on-request");
  vi.stubEnv("OTHER_SETTING", "unrelated");
  const node = invoke(["print-config"]).mcpClientConfig.mcpServers["codex-control-plane-mcp"];
  expect(node.command).toBe(process.execPath);
  expect(node.args).toEqual([join(import.meta.dirname, "..", "src", "server.js")]);
  const bin = join(home, "custom bin");
  vi.stubEnv("CODEX_WORKSPACE_PLANE_BIN", bin);
  const entry = invoke(["print-config"]).mcpClientConfig.mcpServers["codex-control-plane-mcp"];
  expect(entry.command).toBe(join(bin, "codex-control-plane-mcp" + (process.platform === "win32" ? ".exe" : "")));
  expect(entry.env.CODEX_MCP_DEFAULT_SANDBOX).toBe("workspace-write");
  expect(entry.env.CODEX_MCP_ALLOWED_SANDBOXES).toBe("workspace-write");
  expect(entry.env.CODEX_MCP_ALLOWED_APPROVAL_POLICIES).toBe("on-request");
  expect(entry.env).not.toHaveProperty("OTHER_SETTING");
});

test("rejects Bridge overrides, relative executables and malformed flags before installing hooks", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const flag of ["--projects-root", "--allowed-root", "--state-db", "--codex-home", "--typo"]) {
    expect(main(["init", flag, "."])).toBe(2);
  }
  expect(main(["doctor", "--skip-hooks"])).toBe(2);
  expect(main(["print-config", "--skip-smoke"])).toBe(2);
  expect(error).toHaveBeenCalledTimes(7);
  bridge("./other");
  expect(invoke(["init"], 1).error.message).toMatch(/absolute/);
  expect(existsSync(join(home, ".codex"))).toBe(false);
});

test("standalone administration resolves relative state paths and multiple allowed roots", () => {
  vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", undefined);
  const entry = invoke(["print-config", "--state-db", "db", "--projects-root", ".",
    "--allowed-root", root, "--allowed-root", home]).mcpClientConfig.mcpServers["codex-control-plane-mcp"];
  expect(entry).toEqual({
    command: "codex-control-plane-mcp",
    env: {
      CODEX_MCP_STATE_DB: join(realpathSync.native(process.cwd()), "db"), CODEX_PROJECTS_ROOT: realpathSync.native(process.cwd()),
      CODEX_ALLOWED_ROOTS: root + ";" + home,
    },
  });
  const init = invoke(["init", "--skip-smoke", "--state-db", join(home, "state.db"), "--codex-home", join(home, "custom")]);
  expect(init.hooks).toMatchObject({ hooksJson: join(home, "custom", "hooks.json"), stateDb: join(home, "state.db") });
});
