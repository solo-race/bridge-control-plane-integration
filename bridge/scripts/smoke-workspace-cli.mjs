import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import manifest from "../package.json" with { type: "json" };

const home = await realpath(await mkdtemp(join(tmpdir(), "gpt-repo-cli-")));
const cli = fileURLToPath(new URL("../../gpt-repo", import.meta.url));
const installed = join(home, "installed-gpt-repo");
const repo = join(home, "main worktree");
const nested = join(repo, "src");
const linked = join(home, "linked");
const runtime = fileURLToPath(new URL("../../control-plane/tests/fixtures/local_runtime.ts", import.meta.url));
const config = join(home, "bridge.json");
const env = {
  PATH: [home, dirname(process.execPath), process.env.PATH].join(delimiter), HOME: home, XDG_STATE_HOME: join(home, "state"),
  GPT_REPO_CONFIG: config, CODEX_MCP_STATE_DB: join(home, "remote.sqlite"),
  CODEX_BINARY_PATH: runtime, CODEX_MCP_PI_BINARY: runtime
};

function run(cwd, args, input = "", code = 0, executable = cli) {
  const result = spawnSync(executable, args, { cwd, env, input, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, code, `${args.join(" ")}: ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

try {
  await symlink(new URL("../" + manifest.bin["gpt-repo"], import.meta.url), installed);
  await symlink(cli, join(home, "gpt-repo"));
  await mkdir(nested, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, env });
  git("init", "-q");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "--allow-empty", "-qm", "base");
  git("worktree", "add", "--detach", "-q", linked);

  for (const [cwd, root, other, runner, prefix, executable] of [
    [nested, repo, linked, "codex_app_server", "readOnly", "gpt-repo"],
    [linked, linked, repo, "pi_rpc", "Pi", installed]
  ]) {
    const args = ["delegate", "run", "-", "--runner", runner, "--timeout", "15"];
    const delivered = JSON.parse(run(cwd, args, "plain text", 0, executable));
    assert.equal(delivered.status, "completed");
    assert.equal(delivered.result, prefix + ": plain text");
    assert.equal(delivered.sessionResult.produced, true);
    const status = ["delegate", "status", delivered.operationId];
    assert.equal(JSON.parse(run(root, status)).result, delivered.result);
    assert.equal(JSON.parse(run(other, status, "", 2)).ok, false);
    const empty = JSON.parse(run(cwd, args, "empty", 1));
    assert.equal(empty.status, "failed");
    assert.equal(empty.lastError, "no_session_result");
  }
  assert.equal(existsSync(config), false);
  assert.equal(existsSync(env.CODEX_MCP_STATE_DB), false);

  // Grant only the linked worktree. Neither the caller's cwd nor local history becomes exposed.
  const exposed = () => JSON.parse(run(nested, ["tools", "invoke", "repo_list_roots"], "{}")).structuredContent.repos;
  run(nested, ["mcp", "add", linked, "--id", "approved", "--mode", "write"]);
  assert.deepEqual(exposed().map(repo => repo.repo_id), ["approved"]);
  run(nested, ["runner", "add", "approved", "--enable"]);
  assert.equal(run(nested, ["runner", "list"]).trim(), "approved");
  const before = await readFile(config, "utf8");
  const server = fileURLToPath(new URL("../../control-plane/dist/server.js", import.meta.url));
  assert.equal(JSON.parse(before).delegation_runner.control_plane.executable, server);
  const artifact = JSON.parse(run(nested, ["delegate", "run", "artifact", "--timeout", "15"]));
  assert.deepEqual(artifact.sessionResult, { produced: true, source: "artifact" });
  assert.equal(artifact.result, null);
  assert.equal(await readFile(config, "utf8"), before);
  assert.equal(existsSync(env.CODEX_MCP_STATE_DB), false);

  // An explicit admin action can now initialize that remote database and
  // install hooks in the fixture home, using the same MCP executable.
  const init = JSON.parse(run(nested, ["plane", "admin", "init"]));
  const entry = init.mcpClientConfig.mcpServers["codex-control-plane-mcp"];
  assert.equal(init.protocolSmoke.ok, true);
  assert.equal(entry.command, process.execPath);
  assert.deepEqual(entry.args, [server]);
  assert.equal(entry.env.CODEX_WORKSPACE_BRIDGE_CONFIG, config);
  assert.equal(entry.env.CODEX_MCP_EXECUTION_MODE, "client");
  const hooks = JSON.parse(run(nested, ["plane", "hooks", "status"]));
  assert.equal(hooks.installed, true);
  assert.equal(hooks.stateDb, env.CODEX_MCP_STATE_DB);
  assert.equal(hooks.stateDbExists, true);
  run(nested, ["mcp", "remove", "approved"]);
  assert.deepEqual(exposed(), []);
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")).delegation_runner.repos, []);
  process.stdout.write("Built gpt-repo passed local Codex/Pi delivery, worktree isolation, MCP exposure, admin and hook checks.\n");
} finally {
  await rm(home, { recursive: true, force: true });
}
