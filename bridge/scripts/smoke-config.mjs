import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { parse } from "smol-toml";
import { initialize_schema } from "../../control-plane/dist/storage_schema.js";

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
  run(toml, "runner", "remove", "ship");
  run(toml, "mcp", "mode", "ship", "ship");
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
  const db = new DatabaseSync(state);
  try {
    initialize_schema(db);
    db.exec("INSERT INTO codex_operations(operation_id,operation_type,status,phase,request_json,created_at,updated_at) VALUES('fixture','task','running','running','{}','now','now')");
    assert.equal(command(json, ...apply).status, 1);
    assert.equal(existsSync(migrated), false);
    db.exec("UPDATE codex_operations SET status='completed'");
  } finally { db.close(); }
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
