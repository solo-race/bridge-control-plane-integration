import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { future_iso } from "../src/common.js";
import { record_payload } from "../src/hook_installer.js";
import { ToolService } from "../src/tools.js";
import { fixture_executable, service_fixture } from "./service_fixture.js";

const build = mkdtempSync(join(tmpdir(), "plane-crash-"));
beforeAll(() => {
  // Exercise the real worker entry point, never a possibly stale dist tree.
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--noCheck", "--outDir", build], {
    cwd: join(import.meta.dirname, ".."), timeout: 30_000,
  });
  writeFileSync(join(build, "package.json"), '{"type":"module"}');
}, 35_000);
afterAll(() => rmSync(build, { recursive: true, force: true }));

function setup() {
  const { config, root, storage } = service_fixture({
    execution_mode: "client", max_active_turns_global: 1,
    allowed_sandboxes: ["read-only", "workspace-write"], allowed_approval_policies: ["on-request"],
  });
  const project = join(root, "Project");
  mkdirSync(project);
  config.allowed_roots = [project];
  config.pi_binary_path = fixture_executable(root, "pi_rpc");
  writeFileSync(config.projects_registry_path, JSON.stringify([{ project_id: "own", root_path: project }]));
  const file = join(root, "worker.json");
  const log = join(root, "worker.log");
  writeFileSync(file, JSON.stringify(config));
  const connect = () => {
    const client = new ToolService(config);
    onTestFinished(() => client.close());
    return client;
  };
  const start = async (journal = false) => {
    const worker = spawn(process.execPath, [join(build, "worker.js"), "--interval-seconds", "0.25"], {
      cwd: root, env: {
        PATH: process.env.PATH, HOME: root, CODEX_CONTROL_PLANE_MCP_CONFIG: file,
        // The serialized config also contains configured-mode defaults.
        CODEX_MCP_PERMISSION_MODE: "inherit",
        CODEX_CONTROL_PLANE_MCP_LOG: log, JOURNAL_STREAM: journal ? "8:123" : undefined,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let errors = "";
    worker.stderr.on("data", chunk => { errors += chunk; });
    const exited = once(worker, "exit");
    onTestFinished(async () => {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGTERM");
      await exited;
    });
    const row = () => storage.list_workers().find(w => w.pid === worker.pid && w.status === "running");
    await vi.waitFor(() => expect(row(), errors).toBeDefined(), { timeout: 5000 });
    return {
      workerId: row()!.worker_id,
      crash: async () => {
        worker.kill("SIGKILL");
        expect(await exited).toEqual([null, "SIGKILL"]);
      },
      stop: async () => {
        const closed = once(worker, "close");
        worker.kill("SIGTERM");
        expect(await closed).toEqual([0, null]);
        return errors;
      },
    };
  };
  return { storage, root, project, log, start, connect };
}

const runId = "2026-12-29T153000Z-one-run";
it.skipIf(process.platform === "win32").each([
  { journal: true, id: `gpt-repo:private:repo:${runId}`, claimed: true },
  { journal: false, id: `gpt-repo:private:repo:${runId}`, claimed: true },
  { journal: true, id: `gpt-repo:private:repo:${runId}/other`, claimed: false },
  { journal: true, id: `private:${runId}`, claimed: false },
])("logs the operation and only a validated run ID on claim (journal=$journal, id=$id)", async ({ journal, id, claimed }) => {
  const { root, log, start, connect, storage } = setup();
  const { operationId } = connect().operations.codex_submit_task({
    operation_type: "start_chat", project_id: "own", message: "private prompt", client_request_id: id,
  });
  const worker = await start(journal);
  await vi.waitFor(() => expect(storage.get_operation(operationId)?.turn_id).toBeTruthy(), { timeout: 5000 });
  const stderr = await worker.stop();
  const file = readFileSync(log, "utf8");
  expect(file + stderr).not.toMatch(/private:|private prompt/);
  const claim = { event: "worker_claimed", operation_id: operationId, ...(claimed ? { run_id: runId } : {}) };
  expect(file).toContain(JSON.stringify(claim));
  expect(file).toContain('"event":"worker_process_exit"');
  if (!claimed) expect(file + stderr).not.toContain(runId);
  expect(stderr).not.toContain(root);
  const events = stderr.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  expect(events).toEqual(journal && process.platform === "linux" ? [
    { event: "worker_started" },
    claim,
    expect.objectContaining({ event: "worker_process_exit", runtime: "codex_app_server", generation: expect.any(Number) }),
    { event: "worker_stopped" },
  ] : []);
});

it.skipIf(process.platform !== "linux")("keeps rejected worker arguments out of the journal", () => {
  const { status, stderr } = spawnSync(process.execPath, [join(build, "worker.js"), "--private-argument"], {
    env: { JOURNAL_STREAM: "8:123", CODEX_CONTROL_PLANE_MCP_LOG: join(build, "invalid-args.log") }, encoding: "utf8",
  });
  expect(status).toBe(2);
  expect(JSON.parse(stderr.split("\n").find(line => line.startsWith("{"))!)).toEqual(expect.objectContaining({
    event: "worker_startup_failed", code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
  }));
  expect(stderr).not.toContain("private-argument");
});

it.skipIf(process.platform === "win32")("keeps a failed RPC distinct from a normal worker shutdown", async () => {
  const { log, start, connect, storage } = setup();
  const { operationId } = connect().operations.codex_submit_task({
    operation_type: "start_chat", project_id: "own", message: "reject start", client_request_id: "reject",
  });
  const worker = await start(true);
  await vi.waitFor(() => expect(storage.get_operation(operationId)?.status).toBe("failed"), { timeout: 5000 });
  const stderr = await worker.stop();
  for (const text of [readFileSync(log, "utf8"), ...(process.platform === "linux" ? [stderr] : [])]) {
    expect(text).toContain('"event":"worker_rpc_failed"');
    expect(text).toContain('"method":"turn/start"');
    expect(text).toContain('"code":"CODEX_SEND_FAILED"');
    expect(text).toContain('"detail":"Rejected prompt."');
    expect(text).toContain('"event":"worker_operation_error","operation_id":"' + operationId + '"');
    expect(text).not.toContain("reject start");
  }
  expect(storage.get_operation(operationId)?.status).toBe("failed");
});

it.skipIf(process.platform === "win32").each([
  ["codex_app_server", "render", "observation_stale"],
  ["codex_app_server", "hold start receipt", "turn_receipt_pending"],
  ["pi_rpc", "cancel", "worker_lease_expired"],
])("does not replay %s (%s) or release claims when a worker is killed and replaced", async (runner, message, reason) => {
  const { storage, root, project, start, connect } = setup();
  const args = { operation_type: "start_chat", project_id: "own", message, runner, client_request_id: "one" };
  const client = connect();
  const { operationId: operation_id } = client.operations.codex_submit_task(args);
  const first = await start();
  const sent = () => runner === "pi_rpc"
    ? readFileSync(join(root, "commands"), "utf8").trim().split("\n").filter(line => JSON.parse(line).type === "prompt")
    : storage.list_app_server_events().filter(event => event.method === "turn/start");
  await vi.waitFor(() => {
    expect(sent()).toHaveLength(1);
    const row = storage.get_operation(operation_id)!;
    expect(row.status).toBe("running");
    if (message !== "hold start receipt") expect(row.turn_id).toBeTruthy();
  }, { timeout: 5000 });
  await first.crash();
  await client.close();
  // The replacement has no handle for the old runtime. Advance only its
  // persisted clocks; neither a stale heartbeat nor a new one is exit proof.
  const old = future_iso(-720);
  storage.run("UPDATE codex_workers SET last_heartbeat_at = ?", [old]);
  storage.run("UPDATE codex_operations SET lease_expires_at = ? WHERE lease_owner IS NOT NULL", [old]);
  storage.run("UPDATE tracked_turns SET execution_json = json_set(execution_json, '$.lastObservedAt', ?, '$.lastProgressAt', ?)", [old, old]);
  storage.run("UPDATE codex_resource_locks SET expires_at = ?", [old]);
  const replacement = await start();
  expect(replacement.workerId).not.toBe(first.workerId);
  const reader = connect();
  const status = () => reader.operations.codex_get_operation_status({ operation_id });
  expect(status()).toMatchObject({
    status: "running", phase: "recovery_pending", attemptCount: 1, completedAt: null, pollRecommended: true,
    slotState: { claimed: true }, workerState: { workerId: first.workerId, effectiveStatus: "stale" },
    executionObservation: { state: "unknown", reason, currentStatus: null, process: { state: "unknown" } },
    reconciliationState: { trustedTerminal: false },
  });
  expect(reader.operations.codex_submit_task(args)).toMatchObject({ operationId: operation_id, idempotent: true });
  const next = reader.operations.codex_submit_task({ ...args, message: "another", client_request_id: "two" });
  await vi.waitFor(() => expect(storage.get_operation_scheduling(next.operationId)?.queued_reason).toBe("global_slot_limit"));
  expect(reader.worker.codex_get_concurrency_status({}).activeTurnCount).toBe(1);
  expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
  expect(sent()).toHaveLength(1);
  expect(reader.app_server).toBeNull();
  if (message !== "render") return;
  // A later authenticated, same-attempt Stop is evidence, unlike the replacement worker's heartbeat.
  const { threadId: thread_id, turnId: turn_id } = status();
  record_payload({ hook_event_name: "Stop", thread_id, turn_id, cwd: project, last_assistant_message: "recovered" },
    { state_db: storage.path });
  const recovered = status();
  expect(recovered).toMatchObject({ status: "completed", attemptCount: 1, slotState: { claimed: false },
    finalReport: { text: "recovered" }, reconciliationState: { trustedTerminal: true, terminalEvidenceRecovered: true } });
  expect(status().completedAt).toBe(recovered.completedAt);
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
});

it.skipIf(process.platform === "win32")("delivers a persisted completion after SIGKILL before the first Runner poll", async () => {
  const { storage, start, connect } = setup();
  const args = { operation_type: "start_chat", project_id: "own", message: "immediate", client_request_id: "one", sandbox: "read-only" };
  const { operationId: operation_id } = connect().operations.codex_submit_task(args);
  const first = await start();
  await vi.waitFor(() => {
    const turnId = storage.get_operation(operation_id)?.turn_id;
    expect(turnId && storage.get_tracked_turn(turnId)?.status).toBe("completed");
  }, { timeout: 5000 });
  await first.crash();
  await start();
  // No status request should be needed to retire a persisted receipt.
  await vi.waitFor(() => expect(storage.get_operation(operation_id)?.status).toBe("completed"), { timeout: 5000 });
  expect(storage.get_operation_scheduling(operation_id)?.queue_status).toBe("completed");
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  const firstRead = await connect().call("codex_get_operation_status", { operation_id });
  expect(firstRead).toMatchObject({ operationId: operation_id, status: "completed", attemptCount: 1,
    runtimePolicy: { requestedSandbox: "read-only", appliedSandbox: "read-only",
      requestedApprovalPolicy: null, appliedApprovalPolicy: "on-request", appliedSource: "thread/start" },
    finalReport: { text: "already done" }, reconciliationState: { trustedTerminal: true }, pollRecommended: false });
  const replay = connect().operations.codex_submit_task(args);
  expect(replay).toMatchObject({ idempotent: true, operationId: operation_id, status: "completed",
    latestReportHash: firstRead.latestReportHash, completedAt: firstRead.completedAt, slotState: { claimed: false } });
  expect(storage.list_app_server_events().filter(event => event.method === "turn/start")).toHaveLength(1);
  expect(storage.get_prompt_submission_by_operation(operation_id)?.status).toBe("completed");
});
