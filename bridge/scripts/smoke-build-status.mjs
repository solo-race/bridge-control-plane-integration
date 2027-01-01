import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const source = fileURLToPath(new URL("../../", import.meta.url));
const home = await mkdtemp(join(tmpdir(), "build fixture "));
const config = join(home, "config.json");
const cli = join(home, "bridge/dist/cli/connect-gpt.js");
const plane = join(home, "control-plane/dist/server.js");
const env = {
  HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
  PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
  GPT_REPO_CONFIG: config,
  CODEX_MCP_STATE_DB: join(home, "operations.sqlite3"),
  CODEX_CONTROL_PLANE_MCP_LOG: join(home, "plane.log"), PORT: "0"
};
const children = [];
function start(file, environment, ...args) {
  const child = spawn(process.execPath, [file, ...args], { env: environment, cwd: home, stdio: ["ignore", "ignore", "pipe"] });
  createInterface({ input: child.stderr }).on("line", line => {
    const port = line.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (port) env.PORT = port;
  });
  children.push(child);
}
function invoke(file, ...args) {
  return JSON.parse(execFileSync(process.execPath, [file, ...args], { cwd: home, env, encoding: "utf8", timeout: 20000 }));
}
try {
  await symlink(join(source, "node_modules"), join(home, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  // No config, no usable DB and no Git metadata for version queries.
  await mkdir(env.CODEX_MCP_STATE_DB);
  for (const module of ["bridge", "control-plane"]) {
    const directory = join(home, module);
    await cp(join(source, module, "dist"), join(directory, "dist"), { recursive: true });
    const pkg = JSON.parse(await readFile(join(source, module, "package.json"), "utf8"));
    await writeFile(join(directory, "package.json"), JSON.stringify(pkg));
    const metadata = join(directory, "dist/build.json");
    const build = JSON.parse(await readFile(metadata, "utf8"));
    for (const bin of new Set(Object.values(pkg.bin))) {
      assert.deepEqual(invoke(join(directory, bin), "--version"), build);
    }
  }
  await rm(env.CODEX_MCP_STATE_DB, { recursive: true });
  const root = join(home, "repo");
  await mkdir(root);
  await writeFile(config, JSON.stringify({
    repos: [{ repo_id: "test", display_name: "test", root, allow_non_git: true, writes: { enabled: true, allowed_globs: ["**"] } }],
    delegation_runner: { enabled: true, repos: ["test"], scan_interval_ms: 1000, control_plane: { executable: plane } }
  }));
  start(join(home, "bridge/dist/server.js"), env);
  start(join(home, "bridge/dist/runner/main.js"), env, "--config", config);
  start(join(home, "control-plane/dist/worker.js"), { ...env, GPT_REPO_CONFIG: undefined, CODEX_WORKSPACE_BRIDGE_CONFIG: config });
  const roles = ["bridge", "runner", "worker"];
  let status;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await delay(250);
    for (const child of children) assert.equal(child.exitCode, null, "fixture process exited");
    if (env.PORT === "0") continue;
    status = invoke(cli, "plane", "status");
    if (roles.every(role => status[role].state === "current")) break;
  }
  for (const role of roles) assert.equal(status?.[role].state, "current", JSON.stringify(status));
  const original = await readFile(config, "utf8");
  const changed = JSON.parse(original);
  changed.repos[0].pi_project_id = "other";
  await writeFile(config, JSON.stringify(changed));
  assert.equal(invoke(cli, "plane", "status").worker.state, "unknown");
  await writeFile(config, original);
  // Re-run the actual build metadata stage in a source archive without Git,
  // while the three original processes keep publishing their startup builds.
  const generator = join(home, "scripts/build-info.mjs");
  await cp(join(source, "scripts/build-info.mjs"), generator);
  for (const module of ["bridge", "control-plane"]) {
    // A reader holding the old inode must not see a truncated or rewritten file.
    const previous = join(home, module + "-previous.json");
    await link(join(home, module, "dist/build.json"), previous);
    execFileSync(process.execPath, [generator, module], { cwd: home, env });
    assert.deepEqual(JSON.parse(await readFile(previous, "utf8")), status[module === "bridge" ? "bridge" : "worker"].installed);
  }
  const stale = invoke(cli, "plane", "status");
  const client = new Client({ name: "fixture", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.PORT}/mcp`)));
    const response = await client.callTool({ name: "repo_agent_runs", arguments: { repo_id: "test", include_builds: true } });
    assert.equal(response.isError === true, false);
    assert.deepEqual(response.structuredContent.builds, stale);
    // A clean rebuild can temporarily remove build.json. Never substitute
    // the cached runtime identity for missing or invalid installed metadata.
    const metadata = join(home, "bridge/dist/build.json");
    await rm(metadata);
    for (const invalid of [null, "{", "{}"]) {
      if (invalid !== null) await writeFile(metadata, invalid);
      const local = invoke(cli, "plane", "status");
      const remote = await client.callTool({ name: "repo_agent_runs", arguments: { repo_id: "test", include_builds: true } });
      assert.deepEqual(remote.structuredContent.builds, local);
      for (const role of ["bridge", "runner"]) {
        assert.deepEqual(local[role], { running: status[role].running, installed: null, state: "unknown" });
      }
    }
  } finally {
    await client.close();
  }
  for (const role of roles) {
    assert.deepEqual(stale[role].running, status[role].running);
    assert.equal(stale[role].state, "restart_required");
    assert.equal(stale[role].installed.release, null);
    assert.equal(stale[role].installed.sha, null);
  }
  process.stdout.write("Verified offline versions, live heartbeats and old processes after replacement.\n");
} finally {
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, "close");
    child.kill();
    await closed;
  }));
  await rm(home, { recursive: true, force: true, maxRetries: 4 });
}
