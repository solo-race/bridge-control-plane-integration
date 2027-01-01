// Exercise the built entrypoints in isolation, never an installed service or real runtime.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ServiceLogsService } from "../src/services/service-logs-service.ts";
import { createWindowsSource } from "../src/services/service-logs/windows.ts";

const windows = process.platform === "win32";
const resolve = relative => fileURLToPath(new URL(relative, import.meta.url));
const home = await realpath(await mkdtemp(join(tmpdir(), "bridge-restart-")));
// The bundled Windows reader resolves .runtime relative to dist/server.js.
// Install a temporary copy under Bridge for module resolution, never touch
// the checkout's running services or their logs.
const installation = await mkdtemp(resolve("../.restart-smoke-"));
const runtimeDirectory = join(installation, ".runtime");
const root = join(home, "fixture");
const config = join(home, "bridge.json");
const fixture = resolve("../../control-plane/tests/fixtures/local_runtime.ts");
const runtime = windows ? join(home, "runtime.cmd") : fixture;
const workerLog = join(home, "worker.log");
const files = { bridge: "mcp.stderr.log", runner: "runner.stderr.log", worker: "worker.stderr.log" };
const fileLogs = new ServiceLogsService(createWindowsSource({ runtimeDirectory, workerLog }));
const logs = input => windows ? call("repo_service_logs", input) : fileLogs.read(input);
const env = {
  PATH: dirname(process.execPath) + delimiter + process.env.PATH,
  ...(windows ? { SYSTEMROOT: process.env.SYSTEMROOT, COMSPEC: process.env.COMSPEC } : {}),
  HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
  GPT_REPO_CONFIG: config, GPT_REPO_HOST: "127.0.0.1", PORT: "0", GPT_REPO_SERVICE_LOGS: "1",
  CODEX_WORKSPACE_BRIDGE_CONFIG: config, CODEX_CONTROL_PLANE_MCP_LOG: workerLog,
  CODEX_ALLOWED_ROOTS: home, CODEX_BINARY_PATH: runtime, WORKER_SMOKE_REPO: root
};
const args = {
  bridge: [join(installation, "dist", "server.js")],
  runner: [resolve("../dist/runner/main.js"), "--config", config],
  worker: [resolve("../../control-plane/dist/worker.js"), "--interval-seconds", "0.25"]
};
const children = new Map();
let client;

async function waitFor(label, check) {
  const until = Date.now() + 45_000;
  while (Date.now() < until) {
    for (const [service, child] of children) {
      assert.equal(child.exitCode ?? child.signalCode, null, service + " stopped unexpectedly");
    }
    const value = await check();
    if (value) return value;
    await delay(250);
  }
  assert.fail("Timeout: " + label);
}

const read = path => readFile(path, "utf8").catch(error => {
  if (error.code !== "ENOENT") throw error;
  return "";
});

async function start(service) {
  const output = join(runtimeDirectory, files[service]);
  const offset = (await read(output)).length;
  const fd = openSync(output, "a");
  const child = spawn(process.execPath, args[service], {
    cwd: home, env, windowsHide: true, stdio: ["ignore", "ignore", fd]
  });
  closeSync(fd);
  children.set(service, child);
  await once(child, "spawn");
  if (service === "bridge") {
    const origin = await waitFor(service, async () =>
      (await read(output)).slice(offset).match(/listening on (http:\/\/127\.0\.0\.1:\d+)\//)?.[1]);
    client = new Client({ name: "restart-smoke", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp")), { timeout: 10_000 });
  } else if (service === "runner") {
    await waitFor(service, async () => {
      const raw = await read(join(root, ".chatgpt/codex-runs/.runner-supervisor.json"));
      return raw && JSON.parse(raw).publisher_pid === child.pid && JSON.parse(raw).status === "ready";
    });
  } else {
    await waitFor(service, async () => (await read(workerLog)).split("\n").some(line =>
      line.includes("pid=" + child.pid + " ") && line.includes("worker_started")));
  }
}

async function stop(service) {
  const child = children.get(service);
  if (service === "bridge") await client?.close();
  children.delete(service);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  if (windows) {
    execFileSync(join(process.env.SystemRoot, "System32", "taskkill.exe"),
      ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", timeout: 10_000, windowsHide: true });
  } else child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [code] = await exit;
    if (!windows) assert.equal(code, 0, service + " did not shut down cleanly");
  } finally {
    clearTimeout(timer);
  }
}

async function call(name, input) {
  const result = await client.callTool({ name, arguments: input }, undefined, { timeout: 15_000 });
  assert.ok(!result.isError, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}

async function submit(run_id) {
  const ref = { repo_id: "fixture", run_id };
  // Each status poll adds a matching audit line. Read the first entry after
  // this cursor, not a bounded tail that can lose the submission.
  const bridgeQuery = { service: "bridge", run_id, limit: 1 };
  const { next_cursor: beforeSubmit } = await logs(bridgeQuery);
  await call("repo_write_codex_task", {
    ...ref, prompt: "Report the current state.", authorization_scope: ["README.md"],
    runner: { mode: "queued", requested_runner: "codex_app_server" }
  });
  const run = await waitFor(run_id, async () => {
    const { run } = await call("repo_agent_runs", ref);
    return run.status?.completed_at && run;
  });
  // Log availability is not a result. Assert the recorded Plane terminal first.
  assert.equal(run.control_plane_status, "completed");
  assert.equal(run.status.status, "completed");
  assert.equal(run.status.execution.outcome, "completed");
  assert.equal(run.status.execution.trusted_terminal, true);
  const path = join(root, ".chatgpt/codex-runs", run_id, "runner.control-plane.json");
  const { operation_id } = JSON.parse(await read(path));
  assert.ok(operation_id);
  const workerLogs = await logs({ service: "worker", run_id, operation_id });
  assert.ok(workerLogs.lines.some(line => line.message.includes("worker_claimed")));
  const runnerLogs = await logs({ service: "runner", run_id, operation_id });
  assert.ok(runnerLogs.lines.some(line => line.message.includes("runner_bound")));
  const bridgeLogs = await logs({ ...bridgeQuery, cursor: beforeSubmit });
  assert.ok(bridgeLogs.lines.some(line => line.message.includes("repo_write_codex_task")));
  return { ref, execution: run.status.execution };
}

try {
  await cp(resolve("../dist"), join(installation, "dist"), { recursive: true });
  await mkdir(runtimeDirectory);
  await mkdir(root);
  await mkdir(join(home, ".codex"));
  await writeFile(join(home, ".codex", "auth.json"), "{}");
  if (windows) await writeFile(runtime, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  const git = (...args) => execFileSync("git", args, { cwd: root, env });
  git("init", "-q");
  await writeFile(join(root, ".gitignore"), ".chatgpt/\n");
  await writeFile(join(root, "README.md"), "# Fixture\n");
  git("add", "README.md", ".gitignore");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "base");
  await writeFile(config, JSON.stringify({
    repos: [{ repo_id: "fixture", display_name: "fixture", root,
      writes: { enabled: true, allowed_globs: ["README.md", ".chatgpt/codex-runs/**"] } }],
    delegation_runner: {
      enabled: true, repos: ["fixture"], scan_interval_ms: 1000, poll_interval_ms: 1000,
      control_plane: { executable: resolve("../../control-plane/dist/server.js") }
    }
  }));
  await start("worker");
  // A direct runner invocation only has --config. After restart it also
  // receives the service's explicit binding. Both must reach this worker.
  delete env.CODEX_WORKSPACE_BRIDGE_CONFIG;
  await start("runner");
  env.CODEX_WORKSPACE_BRIDGE_CONFIG = config;
  await start("bridge");
  const prior = await submit("2026-12-16T120000Z-before-restarts");
  const { next_cursor } = await logs({ service: "runner" });
  for (const service of ["bridge", "runner", "worker"]) {
    const peers = [...children].filter(([key]) => key !== service);
    await stop(service);
    await start(service);
    for (const [key, peer] of peers) assert.equal(children.get(key), peer);
    const { run } = await call("repo_agent_runs", prior.ref);
    assert.deepEqual(run.status.execution, prior.execution);
  }
  await submit("2026-12-16T120001Z-after-restarts");
  const page = await logs({ service: "runner", cursor: next_cursor });
  assert.ok(page.lines.some(line => line.message.includes("after-restarts")));
  process.stdout.write("Verified independent Bridge, Runner and Worker restarts, terminal receipts and correlated service logs.\n");
} catch (error) {
  for (const path of [...Object.values(files).map(name => join(runtimeDirectory, name)), workerLog]) {
    process.stderr.write((await read(path)).slice(-2000));
  }
  throw error;
} finally {
  await Promise.all([...children.keys()].map(stop));
  await Promise.all([home, installation].map(path => rm(path, { recursive: true, force: true, maxRetries: 5 })));
}
