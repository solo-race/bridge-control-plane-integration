import { BUILD } from "../src/build.js";
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { canonical_json, future_iso, now_iso, sha256, type Payload } from "../src/common.js";
import { config_fingerprint_summary } from "../src/diagnostic_payloads.js";
import { COMMAND_APPROVAL_METHOD, PendingInteractionManager } from "../src/pending_interactions.js";
import type { McpStorage } from "../src/storage.js";
import { service_fixture } from "./service_fixture.js";

function addWorker(storage: McpStorage, id: string, age = 0, role = "worker") {
  storage.upsert_worker({
    worker_id: id, role, status: "running", hostname: "host", pid: 101, config_fingerprint: id,
    runners: { codex_app_server: true, pi_rpc: null },
    started_at: now_iso(Date.now() - 600_000), last_heartbeat_at: now_iso(Date.now() - age * 1000),
  });
}

function addEntry(storage: McpStorage, id: string, queue_status: string, row: Payload = {}, queued_reason: string | null = null) {
  const now = now_iso();
  expect(storage.create_operation({
    operation_id: id, operation_type: "start_chat", request_json: "{}", phase: queue_status, status: queue_status,
    project_id: "project", created_at: now, updated_at: now, ...row,
  })).toBe(true);
  storage.upsert_operation_scheduling({
    operation_id: id, queue_status, queued_reason, resource_keys: ["file"], agent_id: "agent",
    priority: "normal", estimated_cost_class: "normal", created_at: now, updated_at: now,
  });
}

it.each([false, true])("rejects admission and claims from pre-receipt workers (inherit=%s)", async inherit_permissions => {
  const { config, service, storage, project_id } = service_fixture({ execution_mode: "client", inherit_permissions });
  // Reproduce the old worker's identity with the exact same paths and defaults.
  const { codexHome, sessionsDir, codexStateDb, stateDbPath, allowedRoots } = config_fingerprint_summary(config);
  const legacy = {
    codexHome, sessionsDir, codexStateDb, stateDbPath, allowedRoots,
    ...(inherit_permissions && { permissionMode: "inherit" }),
  };
  const worker_config_fingerprint = sha256(canonical_json(legacy, true));
  addWorker(storage, worker_config_fingerprint);
  const request = {
    project_id, operation_type: "start_chat", message: "read only", sandbox: "read-only", collaboration_mode: "plan",
  };
  expect((await service.call("codex_submit_task", { ...request, worker_admission: "require_compatible" })).error)
    .toMatchObject({ code: "CODEX_WORKER_UNAVAILABLE", details: { reason: "config_fingerprint_mismatch" } });
  expect(storage.list_operations()).toEqual([]);
  const { operationId } = await service.call("codex_submit_task", request);
  const now = now_iso();
  expect(storage.list_startable_operations({ now, worker_config_fingerprint })).toEqual([]);
  const lease = { now, lease_owner: "legacy", lease_expires_at: future_iso(60), worker_config_fingerprint };
  expect(storage.acquire_operation_lease(operationId, lease)).toBeNull();
  expect(storage.acquire_operation_lease(operationId, {
    ...lease, lease_owner: "current", worker_config_fingerprint: service.config_fingerprint,
  })).toMatchObject({ lease_owner: "current" });
});

it("distinguishes stale and observe heartbeats from a live worker", () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  addWorker(storage, "stale", 130);
  addWorker(storage, "observe", 0, "observe");
  const stale = service.worker.codex_get_worker_status({});
  expect(stale).toMatchObject({ executionMode: "client", pollRecommended: true, nextRecommendedAction: "inspect_worker_health" });
  expect(stale.workers).toContainEqual(expect.objectContaining({ workerId: "stale", status: "running", effectiveStatus: "stale" }));
  expect(stale.admission).toEqual({ ready: false, reason: "stale_heartbeat" });
  addWorker(storage, service.config_fingerprint);
  expect(service.worker.codex_get_worker_status({})).toMatchObject({
    nextRecommendedAction: "none", pollRecommended: false, admission: { ready: true, reason: "compatible_worker_available" },
  });
});

it("does not admit on an observe, degraded, legacy or invalid worker, or a recently exited local process", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const status = () => service.worker.codex_get_worker_status({});
  const blocked = (reason: string) => expect(status().admission).toEqual({ ready: false, reason });
  blocked("no_live_worker");
  addWorker(storage, "observe", 0, "observe");
  blocked("no_live_worker");
  const row = {
    worker_id: "candidate", role: "worker", status: "running", hostname: "host", pid: 101,
    config_fingerprint: service.config_fingerprint, started_at: now_iso(), last_heartbeat_at: now_iso(),
  };
  storage.upsert_worker(row);
  blocked("worker_unavailable");
  const candidate = { ...row, runners: { codex_app_server: true, pi_rpc: null } };
  storage.upsert_worker({ ...candidate, status: "degraded" });
  blocked("worker_unavailable");
  for (const last_heartbeat_at of ["bad", future_iso(900), future_iso(-25)]) {
    storage.upsert_worker({ ...candidate, last_heartbeat_at });
    blocked("stale_heartbeat");
  }
  const exited = spawnSync(process.execPath, ["-e", ""]);
  expect(exited.status).toBe(0);
  storage.upsert_worker({ ...candidate, pid: exited.pid, hostname: hostname() });
  blocked("worker_unavailable");
  expect(status().workers).toContainEqual(expect.objectContaining({ workerId: row.worker_id, effectiveStatus: "exited" }));
  expect(await service.call("codex_get_worker_status", { runner: "unregistered" })).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
});

it("only reports builds from live workers bound to the same config", () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  addWorker(storage, "different");
  addWorker(storage, "stale", 130);
  addWorker(storage, "observe", 0, "observe");
  storage.run("UPDATE codex_workers SET config_fingerprint = ? WHERE worker_id != 'different'", [service.config_fingerprint]);
  storage.run("UPDATE codex_workers SET runners_json = ?", [JSON.stringify({ build: BUILD })]);
  expect(service.worker.codex_get_worker_status({}).liveWorkerBuilds).toEqual([]);
  addWorker(storage, service.config_fingerprint);
  expect(service.worker.codex_get_worker_status({}).liveWorkerBuilds).toEqual([null]);
});

it("checks the requested runner across the full worker set, not just the returned page", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client", pi_binary_path: process.execPath });
  const status = (runner: string) => service.call("codex_get_worker_status", { runner, limit: 1 });
  addWorker(storage, service.config_fingerprint, 3);
  addWorker(storage, "unrelated");
  storage.run("UPDATE codex_workers SET runners_json = ? WHERE worker_id = ?",
    [JSON.stringify({ codex_app_server: true, build: BUILD }), service.config_fingerprint]);
  expect(await status("codex_app_server")).toMatchObject({
    liveWorkerBuilds: [BUILD],
    workers: [{ workerId: "unrelated" }], admission: { ready: true, reason: "compatible_worker_available" },
  });
  expect((await status("pi_rpc")).admission).toEqual({ ready: false, reason: "runner_unavailable" });
  storage.run("UPDATE codex_workers SET runners_json = ? WHERE worker_id = ?",
    [JSON.stringify({ codex_app_server: false, pi_rpc: true }), service.config_fingerprint]);
  expect((await status("pi_rpc")).admission).toEqual({ ready: true, reason: "compatible_worker_available" });
  expect((await status("codex_app_server")).admission).toEqual({ ready: false, reason: "runner_unavailable" });
  addEntry(storage, "pi", "queued", { submitter_config_fingerprint: service.config_fingerprint, request_json: '{"runner":"pi_rpc"}' },
    "waiting_for_worker");
  expect(service.worker.codex_get_queue_status({ limit: 1 })).toMatchObject({
    queuedOperations: [{ queuedReason: "waiting_for_worker", workerCompatibility: { compatibleWorkerAvailable: true } }],
  });
});

it("reports configuration mismatches and lock blockers in priority order without mutating the queue", () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  addEntry(storage, "op", "queued", { submitter_config_fingerprint: "same" }, "waiting_for_worker");
  const queue = () => service.worker.codex_get_queue_status({});
  expect(queue().queuedOperations[0].workerCompatibility.reason).toBe("no_live_worker");
  expect(queue().nextRecommendedAction).toBe("inspect_worker_health");
  addWorker(storage, "different");
  addWorker(storage, "same", 121);
  expect(queue()).toMatchObject({
    nextRecommendedAction: "inspect_worker_health", queueReasons: { config_fingerprint_mismatch: 1 },
    operations: [{ workerCompatibility: { reason: "config_fingerprint_mismatch", liveWorkerConfigFingerprints: ["different"] } }],
  });
  expect(storage.get_operation_scheduling("op")?.queued_reason).toBe("waiting_for_worker");
  addWorker(storage, "same");
  expect(queue().queuedOperations[0].workerCompatibility.compatibleWorkerAvailable).toBe(true);
  expect(queue().nextRecommendedAction).toBe("wait_for_worker_slot");
  addEntry(storage, "lock", "queued", {}, "resource_lock_conflict");
  addEntry(storage, "pressure", "queued", {}, "app_server_backpressure");
  expect(queue()).toMatchObject({
    nextRecommendedAction: "wait_for_resource_lock", queueSummary: { queued: 3, blockedByLocks: 1 },
    blockedByLocks: [{ operationId: "lock" }], pollRecommended: true,
  });
});

it("hides terminal operations and stale tracked turns and separates auxiliary operations from slots", () => {
  const { service, storage } = service_fixture();
  addEntry(storage, "old", "running", { status: "unknown_after_app_server_exit" });
  addEntry(storage, "done", "running", { turn_id: "completed" });
  addEntry(storage, "steer", "running", { operation_type: "steer_turn", turn_id: "active" });
  addEntry(storage, "fork", "scheduled", { operation_type: "fork_thread" });
  addEntry(storage, "active", "running", { turn_id: "active", thread_id: "thread" });
  for (const [turn_id, status] of [["active", "waiting_for_approval"], ["completed", "completed"]]) {
    storage.upsert_tracked_turn({ turn_id, thread_id: "thread", status, started_at: now_iso(), updated_at: now_iso() });
  }
  const queue = service.worker.codex_get_queue_status({});
  expect(queue).toMatchObject({
    count: 3, queueSummary: { runningTurnOperations: 1, auxiliaryOperations: 2, activeTurnSlots: 1 },
    runningOperations: [{ operationId: "active", slotClaim: { claimed: true, source: "derived_from_running_operation" } }],
    nextRecommendedAction: "none", pollRecommended: false, recommendedPollAfterSeconds: 0,
  });
  expect(service.worker.codex_get_queue_status({ include_terminal: true }).count).toBe(5);
  expect(service.worker.codex_get_queue_status({ status: "scheduled" }).count).toBe(1);
  expect(service.worker.codex_get_concurrency_status({})).toMatchObject({
    activeTurnCount: 1, counts: { global: 1, perAgent: { agent: 1 }, perThread: { thread: 1 }, perProject: { project: 1 } },
    activeOperations: [{ operationId: "active", resourceKeys: ["file"] }],
  });
});

it("classifies forks by initial message, not a stale turn id or absent slot claim", () => {
  const { service, storage } = service_fixture();
  addEntry(storage, "fork-only", "running", { operation_type: "fork_thread", turn_id: "parent" });
  addEntry(storage, "fork-turn", "scheduled", { operation_type: "fork_thread", request_json: '{"message":"go"}' });
  const queue = service.worker.codex_get_queue_status({});
  expect(queue).toMatchObject({
    queueSummary: { activeTurnSlots: 1, auxiliaryOperations: 1 },
    runningOperations: [{ operationId: "fork-turn", slotClaim: { claimed: true, projectKey: "project" } }],
    auxiliaryOperations: [{ operationId: "fork-only" }],
  });
  const status = service.operations.codex_get_operation_status({ operation_id: "fork-turn" });
  expect(status.slotState).toEqual(queue.runningOperations[0].slotClaim);
});

it("counts scheduled and launching turns, but not stale running records, and can omit planned locks", () => {
  const { storage, service } = service_fixture({ max_active_turns_global: 3 });
  addEntry(storage, "scheduled", "scheduled", { status: "queued" });
  addEntry(storage, "launch", "running", { status: "starting_review" });
  addEntry(storage, "stale", "running", { turn_id: "missing" });
  storage.ensure_thread_active_lock_for_operation("launch", {
    thread_id: "thread", project_id: "p", worker_id: "planned", created_at: now_iso(), expires_at: now_iso(Date.now() + 10_000),
  });
  expect(service.worker.codex_get_concurrency_status({})).toMatchObject({
    activeTurnCount: 2, limits: { maxActiveTurnsGlobal: 3 }, resourceLockCount: 1,
    resourceLocks: [{ planned: true, workerId: null, lockMode: "exclusive", threadId: "thread" }],
  });
  expect(service.worker.codex_get_concurrency_status({ include_locks: false }).resourceLocks).toEqual([]);
});

it("bounds command results by Unicode character count and redacts raw paths and app-server data", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const { commandId } = service.enqueue_worker_command("codex_get_runtime_capabilities", { path: "/secret", password: "private" });
  const read = (options: Payload = {}) => service.worker.codex_get_worker_command_status({ command_id: commandId, ...options });
  expect(read()).toMatchObject({ status: "queued", pollRecommended: true, resultAvailable: false, result: null });
  const result_json = JSON.stringify({ path: "/secret", nested: [{ sessionPath: "/s", transcriptPath: "/t" }], appServerResult: { secret: "yes" }, text: "🔥" });
  storage.run("UPDATE codex_worker_commands SET status = 'completed', result_json = ? WHERE command_id = ?", [result_json, commandId]);
  const storedChars = Array.from(result_json).length;
  expect(read()).toMatchObject({
    status: "completed", resultAvailable: true, resultIncluded: true, resultTruncated: false, resultStoredChars: storedChars,
    pollRecommended: false, request: { arguments: { path: "[redacted-path]", password: "[redacted]" } },
    result: {
      path: "[redacted-path]", nested: [{ sessionPath: "[redacted-path]", transcriptPath: "[redacted-path]" }],
      appServerResult: { present: true, redacted: true }, text: "🔥",
    },
  });
  expect(read({ max_result_chars: 0 })).toMatchObject({ result: null, resultWarning: "max_result_chars_zero", resultTruncated: true });
  expect(read({ max_result_chars: 10 })).toMatchObject({ result: { storedChars, truncated: true }, resultWarning: "stored_result_exceeds_max_result_chars" });
  expect(read({ max_result_chars: storedChars }).resultWarning).toBe("compacted_result_exceeds_max_result_chars");
  expect(read({ include_result: false })).toMatchObject({ result: null, resultWarning: "result_omitted_by_request" });
  const status = await service.call("codex_get_worker_status", { include_recent_commands: true });
  expect(status.recentCommands[0]).toMatchObject({ commandId, resultIncluded: false, result: null });
  expect(JSON.stringify(status)).not.toContain("/secret");
});

it("summarizes raw request objects and serialized requests inside stored worker results", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const { commandId } = service.enqueue_worker_command("codex_get_runtime_capabilities", {});
  const raw = { message: "private prompt", input_items: [{ url: "private image" }] };
  const details = { requestPayload: raw, request_json: raw, requestJson: raw };
  const result = { events: [{ details }, { details: { request_json: JSON.stringify(raw) } }] };
  storage.run("UPDATE codex_worker_commands SET status = 'completed', result_json = ? WHERE command_id = ?",
    [JSON.stringify(result), commandId]);
  const status = await service.call("codex_get_worker_command_status", { command_id: commandId });
  const summary = { messageSummary: { chars: 14 }, inputItemState: { count: 1 } };
  expect(status.result.events[0].details).toMatchObject({
    requestPayloadSummary: summary, request_jsonSummary: summary, requestJsonSummary: summary,
  });
  expect(status.result.events[1].details.request_jsonSummary.chars).toBe(JSON.stringify(raw).length);
  expect(JSON.stringify(status)).not.toContain("private");
});

it("makes timed out and unparseable commands unambiguous, and rejects bad lookups", async () => {
  const { storage, service } = service_fixture({ execution_mode: "client" });
  const { commandId: command_id } = service.enqueue_worker_command("codex_restart_app_server", {});
  storage.run("UPDATE codex_worker_commands SET status = 'running', last_error = 'Timed out', result_json = '{' WHERE command_id = ?",
    [command_id]);
  expect(service.worker.codex_get_worker_command_status({ command_id })).toMatchObject({
    ok: true, status: "timed_out", commandTimedOut: true, nextRecommendedAction: "inspect_worker_command",
    recommendedPollAfterSeconds: 0, pollRecommended: false, resultIncluded: true,
    resultWarning: "invalid_result_json", result: { parseError: "invalid_result_json", available: true },
  });
  storage.run("UPDATE codex_worker_commands SET status = 'completed', last_error = NULL, result_json = '42' WHERE command_id = ?",
    [command_id]);
  expect(service.worker.codex_get_worker_command_status({ command_id }).result).toEqual({ value: 42 });
  for (const args of [{ command_id: "unknown" }, {}, { command_id, max_result_chars: 200001 }]) {
    expect((await service.call("codex_get_worker_command_status", args)).error.code).toBe("INVALID_ARGUMENT");
  }
});

it("closes a directed deadline from creation without a worker and never extends it from a claim", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  addEntry(storage, "queued", "queued");
  for (const status of ["queued", "running"]) {
    const { commandId } = await service.call("codex_interrupt_turn", { operation_id: "queued", timeout_seconds: 1 });
    storage.run("UPDATE codex_worker_commands SET status = ?, created_at = ?, updated_at = ? WHERE command_id = ?",
      [status, future_iso(-2), now_iso(), commandId]);
    const result = await service.call("codex_get_worker_command_status", { command_id: commandId });
    expect(result).toMatchObject({ status: "timed_out", pollRecommended: false, commandTimedOut: true,
      delivery: { reason: "deadline_elapsed" }, nextRecommendedAction: "inspect_worker_command" });
    expect(storage.get_worker_command(commandId)?.status).toBe("timed_out");
    expect(storage.get_operation("queued")?.status).toBe("queued");
  }
});

it("distinguishes lost, stopped and unobservable owners without inferring an operation outcome", async () => {
  const { service, storage, project, project_id } = service_fixture({ execution_mode: "client" });
  const thread_id = "thread", turn_id = "turn";
  storage.upsert_tracked_turn({ thread_id, turn_id, project_path: project, project_id, process_generation: 17,
    status: "running", started_at: now_iso(), updated_at: now_iso() });
  const queue = async () => (await service.call("codex_interrupt_turn", { thread_id, turn_id })).commandId;
  const state = (command_id: string) => service.worker.codex_get_worker_command_status({ command_id });
  const first = await queue(), second = await queue(), third = await queue();
  const at = now_iso();
  for (const [id, evidence] of [[first, { claimedAt: at, dispatchingAt: at, sentAt: at }], [second, { claimedAt: at }]]) {
    storage.run("UPDATE codex_worker_commands SET status = 'running', worker_id = 'owner', delivery_json = ? WHERE command_id = ?",
      [JSON.stringify(evidence), id]);
  }
  const owner = { worker_id: "owner", role: "worker", status: "running", hostname: hostname(), pid: process.pid,
    config_fingerprint: service.config_fingerprint, started_at: future_iso(-250), last_heartbeat_at: future_iso(-150),
    app_server_generation: 17 };
  // A higher generation on a different worker and a stale heartbeat prove nothing.
  storage.upsert_worker({ ...owner, worker_id: "unrelated", app_server_generation: 18, status: "stopped" });
  expect(state(first).status).toBe("running");
  storage.upsert_worker(owner);
  expect(state(first).status).toBe("running");
  expect(state(third).status).toBe("queued");
  const exited = spawnSync(process.execPath, ["-e", ""]);
  expect(exited.status).toBe(0);
  storage.upsert_worker({ ...owner, pid: exited.pid });
  expect(state(first)).toMatchObject({ status: "unknown", nextRecommendedAction: "inspect_worker_command", pollRecommended: false,
    delivery: { sentAt: at, reason: "worker_exited" } });
  expect(state(second)).toMatchObject({ status: "failed", delivery: { reason: "worker_exited" } });
  storage.upsert_worker({ ...owner, status: "stopped" });
  expect(state(third)).toMatchObject({ status: "failed", delivery: { reason: "worker_exited" } });
  expect(storage.get_tracked_turn(turn_id)).toMatchObject({ status: "running", interrupt_json: null });
});

it.each(["resolved", "expired", "orphaned", "cleared"])("makes an %s approval diagnostic without claiming or answering it", async kind => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const manager = new PendingInteractionManager(storage);
  const { interaction_id } = manager.create({ method: COMMAND_APPROVAL_METHOD, params: {}, app_server_request_id: 1,
    timeout_seconds: 180, process_generation: 42 });
  const { commandId } = await service.call("codex_answer_pending_interaction", { interaction_id, decision: "decline" });
  if (kind === "expired") storage.run("UPDATE pending_interactions SET expires_at = ?", [future_iso(-1)]);
  else if (kind === "cleared") storage.update_pending_interaction(interaction_id, {
    status: "expired", last_error: "server_request_resolved", resolved_at: now_iso(),
  });
  else storage.update_pending_interaction(interaction_id, {
    status: kind === "resolved" ? "auto_declined" : "orphaned_after_app_server_exit", resolved_at: now_iso(),
  });
  const before = storage.get_pending_interaction(interaction_id);
  expect(await service.call("codex_get_worker_command_status", { command_id: commandId })).toMatchObject({
    status: "failed", pollRecommended: false, workerId: null, delivery: { reason: "interaction_" + (kind === "cleared" ? "resolved" : kind) },
  });
  expect(storage.get_pending_interaction(interaction_id)).toEqual(before);
});
