import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { parse } from "smol-toml";

const home = mkdtempSync(join(tmpdir(), "config '测试' # "));
const cli = join(import.meta.dirname, "../dist/cli/connect-gpt.js");
const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT };
const toml = join(home, "config.local.toml");
const json = join(home, "legacy.json");
const migrated = join(home, "legacy.toml");
const read = path => readFileSync(path, "utf8");
function command(path, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args, "--config", path], { cwd: home, env, encoding: "utf8", timeout: 15000 });
  if (result.error) throw result.error;
  return result;
}
function run(path, ...args) {
  const result = command(path, ...args);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout.trim();
}
function dbPath(path) {
  const data = JSON.parse(run(path, "plane", "admin", "print-config"));
  return data.mcpClientConfig.mcpServers["codex-control-plane-mcp"].env.CODEX_MCP_STATE_DB;
}
try {
  writeFileSync(toml, "\ufeff# keep me\r\n");
  for (const mode of ["read", "write", "ship"]) {
    const root = join(home, mode);
    mkdirSync(join(root, ".git"), { recursive: true });
    run(toml, "mcp", "add", root, "--mode", mode, "--name", 'quoted "repo" #1');
  }
  assert.equal(run(toml, "runner", "list"), "ship");
  assert.ok(read(toml).startsWith("\ufeff# keep me\r\n"));
  const config = parse(read(toml).slice(1));
  assert.deepEqual(config.repos.map(repo => repo.mode), ["read", "write", "ship"]);
  assert.equal(config.delegation_runner.enabled, undefined);
  mkdirSync(toml + ".lock");
  const before = read(toml);
  assert.match(command(toml, "runner", "remove", "ship").stderr, /busy/);
  assert.equal(read(toml), before);
  rmSync(toml + ".lock", { recursive: true });
  run(toml, "runner", "remove", "ship");
  run(toml, "mcp", "mode", "ship", "ship");
  run(toml, "mcp", "mode", "ship", "ship", "--reset-overrides");
  assert.doesNotMatch(run(toml, "runner", "list"), /ship/);
  assert.equal(command(toml, "runner", "add", "read").status, 1);
  run(toml, "runner", "add", "write", "--enable");
  run(toml, "mcp", "mode", "read", "ship");
  assert.equal(run(toml, "runner", "list"), "write\nread");
  run(toml, "mcp", "remove", "read");
  assert.equal(run(toml, "runner", "list"), "write");
  const legacy = JSON.stringify({
    repos: config.repos.map(({ mode, ...repo }) => ({ ...repo,
      writes: { enabled: mode !== "read", allowed_globs: ["**"] },
      operations: mode !== "ship" ? {} : { enabled: true, git_branch_enabled: true, git_stage_enabled: true,
        git_commit_enabled: true, cleanup_enabled: true }
    })),
    delegation_runner: parse(read(toml).slice(1)).delegation_runner
  });
  writeFileSync(json, legacy);
  const migrate = ["config", "migrate"];
  const apply = [...migrate, "--write", "--confirm-idle"];
  assert.deepEqual(JSON.parse(run(json, ...migrate, "--grant-ship").split("\n")[0]).delegated, ["write", "ship"]);
  assert.equal(command(json, ...migrate, "--write").status, 1);
  assert.equal(existsSync(migrated), false);
  const state = dbPath(json);
  assert.match(command(json, ...apply).stdout, /Plane database not found/);
  assert.equal(existsSync(migrated), false);
  assert.equal(existsSync(state), false);
  // Initialize the isolated fixture through the public Plane admin entrypoint.
  const doctor = JSON.parse(run(json, "plane", "admin", "doctor", "--skip-smoke"));
  assert.equal(doctor.hooks.doctor.dbWritable, true);
  const db = new DatabaseSync(state);
  try {
    db.exec("INSERT INTO codex_operations(operation_id,operation_type,status,phase,request_json,created_at,updated_at) VALUES('fixture','task','running','running','{}','now','now')");
    assert.equal(command(json, ...apply).status, 1);
    assert.equal(existsSync(migrated), false);
    db.exec("UPDATE codex_operations SET status='completed'");
  } finally { db.close(); }
  const steering = join(home, ".local", "state", "codex-workspace", "steering");
  mkdirSync(steering, { recursive: true });
  // Match routingPath's native resolution; Windows TEMP can use an 8.3 alias.
  const key = createHash("sha256").update(JSON.stringify([await realpath(json), "write"])).digest("hex");
  const binding = join(steering, key + ".json");
  writeFileSync(binding, JSON.stringify({ operationId: "fixture", routing: { CODEX_MCP_STATE_DB: state } }));
  const conflict = command(json, ...apply);
  assert.equal(conflict.status, 1, conflict.stdout + conflict.stderr);
  assert.match(conflict.stderr, /Runner's state environment: CODEX_MCP_STATE_DB/);
  assert.equal(existsSync(migrated), false);
  writeFileSync(binding, JSON.stringify({ operationId: "fixture", routing: {} }));
  run(json, ...apply);
  assert.match(run(json, ...apply), /Already migrated/);
  assert.equal(command(json, ...apply, "--grant-ship").status, 1);
  assert.equal(read(json), legacy);
  assert.equal(run(migrated, "runner", "list"), run(json, "runner", "list"));
  assert.equal(run(migrated, "mcp", "list"), run(json, "mcp", "list"));
  assert.equal(dbPath(migrated), state);
  const history = new DatabaseSync(state, { readOnly: true });
  try {
    assert.equal(history.prepare("SELECT status FROM codex_operations WHERE operation_id='fixture'").get().status, "completed");
  } finally { history.close(); }
  process.stdout.write("Verified CLI presets, grants, migration and SQLite continuity.\n");
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 4 });
}
