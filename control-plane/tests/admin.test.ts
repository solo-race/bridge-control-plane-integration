import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { initialize_schema } from "../src/storage_schema.js";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "../src/admin.js";
import { future_iso, type Payload } from "../src/common.js";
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

async function invoke(args: string[], expected = 0): Promise<Payload> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const code = await main(args);
  const output = String(log.mock.calls.at(-1)?.[0]);
  log.mockRestore();
  expect(code, output).toBe(expected);
  return JSON.parse(output);
}

test("Bridge configuration never freezes grants or inherits ambient project overrides", async () => {
  const worker = ServerConfig.load();
  const printed = (await invoke(["print-config"])).mcpClientConfig;
  const initialized = await invoke(["init", "--skip-hooks", "--skip-smoke"]);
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
  expect(await invoke(["print-config"], 1)).toMatchObject({ ok: false });
});

test("init uses the selected Node server and hooks share state with doctor", async () => {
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
  const initialized = await invoke(["init"]);
  expect(initialized).toMatchObject({
    hooks: { stateDb: state, installed: true }, protocolSmoke: { ok: true, returnCode: 0 },
    mcpClientConfig: { mcpServers: { "codex-control-plane-mcp": { command: process.execPath, args: [executable] } } },
  });
  expect(await invoke(["doctor", "--skip-smoke"])).toMatchObject({
    status: { stateDb: state }, hooks: { doctor: { dbWritable: true, allEventsInstalled: true } },
    protocolSmoke: { skipped: true },
  });
  writeFileSync(executable, 'console.log(JSON.stringify({result:{serverInfo:{name:"wrong"}}}));');
  expect(await invoke(["doctor"], 1)).toMatchObject({ ok: false, protocolSmoke: { ok: false, returnCode: 0 } });
});

test("installed fallback is independent of cwd and propagates only selected runtime variables", async () => {
  bridge();
  vi.stubEnv("CODEX_MCP_DEFAULT_SANDBOX", "workspace-write");
  vi.stubEnv("CODEX_MCP_ALLOWED_SANDBOXES", "workspace-write");
  vi.stubEnv("CODEX_MCP_ALLOWED_APPROVAL_POLICIES", "on-request");
  vi.stubEnv("OTHER_SETTING", "unrelated");
  const node = (await invoke(["print-config"])).mcpClientConfig.mcpServers["codex-control-plane-mcp"];
  expect(node.command).toBe(process.execPath);
  expect(node.args).toEqual([join(import.meta.dirname, "..", "src", "server.js")]);
  const bin = join(home, "custom bin");
  vi.stubEnv("CODEX_WORKSPACE_PLANE_BIN", bin);
  const entry = (await invoke(["print-config"])).mcpClientConfig.mcpServers["codex-control-plane-mcp"];
  expect(entry.command).toBe(join(bin, "codex-control-plane-mcp" + (process.platform === "win32" ? ".exe" : "")));
  expect(entry.env.CODEX_MCP_DEFAULT_SANDBOX).toBe("workspace-write");
  expect(entry.env.CODEX_MCP_ALLOWED_SANDBOXES).toBe("workspace-write");
  expect(entry.env.CODEX_MCP_ALLOWED_APPROVAL_POLICIES).toBe("on-request");
  expect(entry.env).not.toHaveProperty("OTHER_SETTING");
});

test("rejects Bridge overrides, relative executables and malformed flags before installing hooks", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const flag of ["--projects-root", "--allowed-root", "--state-db", "--codex-home", "--typo"]) {
    expect(await main(["init", flag, "."])).toBe(2);
  }
  expect(await main(["doctor", "--skip-hooks"])).toBe(2);
  expect(await main(["print-config", "--skip-smoke"])).toBe(2);
  expect(error).toHaveBeenCalledTimes(7);
  bridge("./other");
  expect((await invoke(["init"], 1)).error.message).toMatch(/absolute/);
  expect(existsSync(join(home, ".codex"))).toBe(false);
});

test("standalone administration resolves relative state paths and multiple allowed roots", async () => {
  vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", undefined);
  const entry = (await invoke(["print-config", "--state-db", "db", "--projects-root", ".",
    "--allowed-root", root, "--allowed-root", home])).mcpClientConfig.mcpServers["codex-control-plane-mcp"];
  expect(entry).toEqual({
    command: "codex-control-plane-mcp",
    env: {
      CODEX_MCP_STATE_DB: join(realpathSync.native(process.cwd()), "db"), CODEX_PROJECTS_ROOT: realpathSync.native(process.cwd()),
      CODEX_ALLOWED_ROOTS: root + ";" + home,
    },
  });
  const init = await invoke(["init", "--skip-smoke", "--state-db", join(home, "state.db"), "--codex-home", join(home, "custom")]);
  expect(init.hooks).toMatchObject({ hooksJson: join(home, "custom", "hooks.json"), stateDb: join(home, "state.db") });
});

test("check-idle requires an existing DB unless explicitly uninitialized, and checks answers and controls", async () => {
  const state = join(home, "state.sqlite");
  const args = ["check-idle", "--state-id", "a".repeat(64)];
  const plane = join(home, "plane.json");
  writeFileSync(plane, JSON.stringify({ state_db_path: state }));
  vi.stubEnv("CODEX_CONTROL_PLANE_MCP_CONFIG", plane);
  expect((await invoke(args, 1)).error.message).toContain(state);
  expect(await invoke([...args, "--allow-missing-db"])).toEqual({ ok: true, database: "absent" });
  expect(existsSync(state)).toBe(false);
  const db = new DatabaseSync(state);
  try {
    initialize_schema(db);
    db.exec(`INSERT INTO pending_interactions(interaction_id,app_server_request_id,method,status,params_json,created_at,expires_at)
      VALUES ('q','r','answer','pending','{}','now','later')`);
    expect((await invoke(args, 1)).error.message).toContain("pending interactions");
    db.exec(`UPDATE pending_interactions SET status='answered';
      INSERT INTO codex_worker_commands(command_id,command_type,status,request_json,created_at,updated_at)
      VALUES ('c','control','queued','{}','now','now')`);
    expect((await invoke(args, 1)).error.message).toContain("Worker commands");
    db.exec("UPDATE codex_worker_commands SET status='running'");
    expect((await invoke([...args, "--allow-missing-db"], 1)).error.message).toContain("Worker commands");
    db.exec("UPDATE codex_worker_commands SET last_error='Timed out'");
    expect(await invoke(args)).toEqual({ ok: true, idle: true });
    db.exec("UPDATE codex_worker_commands SET delivery_json='{}'");
    expect((await invoke(args, 1)).error.message).toContain("Worker commands");
    db.exec("UPDATE codex_worker_commands SET status='completed'");
    expect(await invoke(args)).toEqual({ ok: true, idle: true });
    vi.stubEnv("CODEX_MCP_STATE_DB", join(home, "other.sqlite"));
    expect((await invoke(args, 1)).error.message).toContain(ServerConfig.load().state_db_path);
  } finally { db.close(); }
});

const checkIdle = ["check-idle", "--state-id", "a".repeat(64)];

function idleFixture() {
  const path = join(home, "idle.sqlite");
  vi.stubEnv("CODEX_MCP_STATE_DB", path);
  const db = new DatabaseSync(path);
  initialize_schema(db);
  return db;
}

test("check-idle ignores expired questions but not deferred answer receipts, without updating either", async () => {
  const db = idleFixture();
  try {
    db.prepare(`INSERT INTO pending_interactions(interaction_id,app_server_request_id,process_generation,method,
      status,params_json,created_at,expires_at) VALUES ('q','r',7,'answer','pending','{}',?,?)`)
      .run(future_iso(-90), future_iso(-30));
    expect(await invoke(checkIdle)).toEqual({ ok: true, idle: true });
    db.exec(`INSERT INTO codex_status_snapshots(snapshot_key,snapshot_type,payload_json,created_at)
      VALUES ('interaction_receipt:q','interaction_receipt','{"generation":7,"requestId":"r"}','now')`);
    expect((await invoke(checkIdle, 1)).error.message).toContain("pending interactions");
    expect(db.prepare("SELECT status FROM pending_interactions").get()?.status).toBe("pending");
  } finally { db.close(); }
});

test("check-idle does not mistake a stale local heartbeat for process exit", async () => {
  const db = idleFixture();
  try {
    db.prepare(`INSERT INTO codex_workers(worker_id,role,status,pid,hostname,started_at,last_heartbeat_at)
      VALUES ('w','worker','running',?,?,?,?)`).run(process.pid, hostname(), future_iso(-120), future_iso(-90));
    expect((await invoke(checkIdle, 1)).error.message).toContain("stop the Worker");
  } finally { db.close(); }
});

test("only expired maintenance claims with a confirmed exited owner cease blocking migration", async () => {
  const db = idleFixture();
  try {
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.status).toBe(0);
    db.prepare(`INSERT INTO codex_workers(worker_id,role,status,pid,hostname,started_at,last_heartbeat_at)
      VALUES ('w','worker','running',?,?,?,?)`).run(exited.pid, hostname(), future_iso(-120), future_iso(-90));
    db.prepare(`INSERT INTO codex_worker_commands(command_id,command_type,status,request_json,delivery_json,
      worker_id,created_at,updated_at) VALUES ('c','codex_restart_app_server','running','{}',?,'w',?,?)`)
      .run(JSON.stringify({ claimedAt: future_iso(-90) }), future_iso(-100), future_iso(-90));
    expect(await invoke(checkIdle)).toEqual({ ok: true, idle: true });
    expect(db.prepare("SELECT status FROM codex_worker_commands").get()?.status).toBe("running");
    db.exec(`UPDATE codex_worker_commands SET request_json='{"arguments":{"timeout_seconds":600}}'`);
    expect((await invoke(checkIdle, 1)).error.message).toContain("Worker commands");
    db.exec("UPDATE codex_worker_commands SET request_json='{}', command_type='codex_interrupt_turn'");
    expect((await invoke(checkIdle, 1)).error.message).toContain("Worker commands");
    db.exec("UPDATE codex_worker_commands SET command_type='codex_restart_app_server',worker_id=NULL");
    expect((await invoke(checkIdle, 1)).error.message).toContain("Worker commands");
  } finally { db.close(); }
});
