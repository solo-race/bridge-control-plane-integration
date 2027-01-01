import { BUILD } from "../src/build.js";
import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { LocalWorktree } from "../src/local_workspace.js";
import { COMMAND_APPROVAL_METHOD } from "../src/pending_interactions.js";
import { sqlite_busy_details } from "../src/storage_database.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker, worker_command_timeout_seconds } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";
import { lifecycle_actions } from "./storage_fixture.js";

function setup(options: ConstructorParameters<typeof ServerConfig>[0] = {}) {
  const fixture = service_fixture({ execution_mode: "client", ...options });
  const { service: client, config, project_id, storage } = fixture;
  function makeWorker(options: ConstructorParameters<typeof ServerConfig>[0] = {}) {
    const service = new ToolService(new ServerConfig({ ...config, execution_mode: "worker", ...options }));
    onTestFinished(async () => { await service.close(); });
    return new CentralWorker(service);
  }
  const worker = makeWorker();
  const submit = (message: string, fields: Payload = {}) => client.operations.codex_submit_task({
    operation_type: "start_chat", project_id, message, client_request_id: message, ...fields,
  }).operationId as string;
  function add(operation_id: string, fields: Payload = {}, request: Payload = {}, resources: string[] = [], agent_id = "a") {
    const now = now_iso();
    expect(storage.create_operation({
      operation_id, operation_type: "start_chat", project_id, cwd: fixture.project, request_json: JSON.stringify(request),
      created_at: now, updated_at: now, status: "queued", phase: "queued", ...fields,
    })).toBe(true);
    client.operations.ensure_operation_scheduling({ operation_id }, { resource_keys: resources, agent_id });
    return storage.get_operation(operation_id)!;
  }
  const join = async () => Promise.all([...worker.service.operation_tasks.values()].map(task => task.promise));
  return { ...fixture, client, worker, makeWorker, add, submit, join };
}

it("submits on a client and dispatches exactly once under competing workers and config changes", async () => {
  const { client, storage, worker, makeWorker, submit, join, project_id } = setup({ inherit_permissions: true });
  const incompatible = makeWorker({ inherit_permissions: false });
  const peer = makeWorker();
  const operation_id = submit("isolated worker task", { sandbox: "read-only", approval_policy: "never" });
  expect(client.app_server).toBeNull();
  const queued = await client.call("codex_get_operation_status", { operation_id });
  expect(queued).toMatchObject({ status: "queued", queueState: { queuedReason: "no_live_worker" } });
  expect(storage.get_operation_scheduling(operation_id)?.queued_reason).toBe("waiting_for_worker");
  incompatible.schedule_startable_operations();
  expect(incompatible.service.operation_tasks.size).toBe(0);
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "queued", lease_owner: null });
  worker.schedule_startable_operations();
  peer.schedule_startable_operations();
  expect(worker.service.operation_tasks.size).toBe(1);
  expect(peer.service.operation_tasks.size).toBe(0);
  expect(storage.get_operation(operation_id)?.lease_owner).toBe(worker.worker_id);
  expect(storage.list_resource_locks({ operation_id })).toContainEqual(expect.objectContaining({
    lock_key: "project:" + project_id + ":write", worker_id: worker.worker_id,
  }));
  await join();
  const row = storage.get_operation(operation_id)!;
  expect(row).toMatchObject({ status: "running", thread_id: "thread", attempt_count: 1, lease_owner: null });
  expect(JSON.parse(row.result_json)).toMatchObject({ effectiveSandboxPolicy: { type: "readOnly" }, effectiveApprovalPolicy: "never" });
  expect(await client.call("codex_get_operation_status", { operation_id })).toMatchObject({
    turnId: row.turn_id, runtimePolicy: { requestedSandbox: "read-only", requestedApprovalPolicy: "never",
      appliedSandbox: "read-only", appliedApprovalPolicy: "never", appliedSource: "thread/start" },
  });
  expect(client.app_server).toBeNull();
  expect(peer.service.app_server).toBeNull();
});

it("keeps a delivered answer if the writer outlasts even the app-server exit cleanup", async () => {
  const { worker, storage, submit, join } = setup({ approval_response_timeout_seconds: 30 });
  const operation_id = submit("silent approval", { sandbox: "workspace-write", resource_keys: ["edit.ts"] });
  worker.schedule_startable_operations();
  await join();
  const app = worker.service.app_server!;
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = app.interactions.list_interactions();
  vi.spyOn(worker.service.storage, "persist_receipt").mockRejectedValueOnce(new Error("database is locked"));
  await expect(app.interactions.answer(interactionId, { decision: "decline" },
    { current_process_generation: app.process_generation })).rejects.toThrow("database is locked");
  expect(await app.request("answer count", {}, 2)).toMatchObject({ answers: 1 });
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await app.stop();
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
    expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
  } finally { writer.close(); }
  worker.schedule_startable_operations();
  expect(storage.get_pending_interaction(interactionId)?.status).toBe("answered");
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "unknown_after_app_server_exit", attempt_count: 1 });
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  expect(app.running).toBe(false);
}, 15_000);

it("reports executable runners, and only schedules operations those runners can start", () => {
  const { makeWorker, add, storage, root } = setup();
  const worker = makeWorker({ codex_binary_path: root, pi_binary_path: join(root, "missing") });
  worker.heartbeat({ status: "running", role: "worker", last_error: null });
  expect(JSON.parse(storage.get_worker(worker.worker_id)?.runners_json)).toEqual({ build: BUILD, codex_app_server: false, pi_rpc: false });
  add("codex");
  add("pi", {}, { runner: "pi_rpc" });
  worker.schedule_startable_operations();
  expect(storage.list_operations()).toHaveLength(2);
  expect(storage.list_operations().every(op => !op.lease_owner && !op.attempt_count)).toBe(true);
  expect(worker.service.operation_tasks.size).toBe(0);

  // A Pi-only worker can make progress despite an unavailable Codex launcher.
  const pi = makeWorker({ codex_binary_path: root, pi_binary_path: process.execPath });
  pi.heartbeat({ status: "running", role: "worker", last_error: null });
  expect(JSON.parse(storage.get_worker(pi.worker_id)?.runners_json)).toEqual({ build: BUILD, codex_app_server: false, pi_rpc: true });
  const dispatch = vi.spyOn(pi.service.operations, "schedule_operation_if_needed").mockImplementation(() => {});
  pi.schedule_startable_operations();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation_id: "pi" }));
});

it("separates query-side configuration mismatch from incompatible worker admission", async () => {
  const { worker, client, makeWorker, storage, project_id } = setup({ inherit_permissions: false });
  const other = makeWorker({ default_approval_policy: "never" });
  const beat = { status: "running", role: "worker", last_error: null };
  other.heartbeat(beat);
  const request = { operation_type: "start_chat", project_id, client_request_id: "once", message: "request" };
  const guarded = { ...request, worker_admission: "require_compatible" };
  expect((await client.call("codex_submit_task", guarded)).error).toMatchObject({
    code: "CODEX_WORKER_UNAVAILABLE", details: { reason: "config_fingerprint_mismatch" },
  });
  expect(storage.list_operations()).toEqual([]);
  const operation_id = (await client.call("codex_submit_task", request)).operationId;
  other.schedule_startable_operations();
  expect(other.service.operation_tasks.size).toBe(0);
  const home = await client.call("codex_get_operation_status", { operation_id });
  expect(home.configRecoveryState).toBeUndefined();
  expect(home.queueState.workerCompatibility.reason).toBe("config_fingerprint_mismatch");
  worker.heartbeat(beat);
  expect(await other.service.call("codex_get_operation_status", { operation_id })).toMatchObject({
    configRecoveryState: { state: "mismatch", queryConfigFingerprint: other.service.config_fingerprint },
    queueState: { queuedReason: "waiting_for_worker", workerCompatibility: { reason: "compatible_worker_available" } },
  });
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "queued", lease_owner: null, attempt_count: 0 });
});

it("publishes a receipt and its operation atomically even before the dispatch continuation runs", async () => {
  const { worker, storage, submit, join } = setup();
  const operation_id = submit("immediate");
  const app = await worker.service.app();
  const start = app.turn_start.bind(app);
  const registered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(app, "turn_start").mockImplementationOnce(async options => {
    const result = await start(options);
    registered.resolve(result.turn.id);
    await release.promise;
    return result;
  });
  worker.schedule_startable_operations();
  try {
    const turn_id = await registered.promise;
    expect(storage.get_tracked_turn(turn_id)?.status).toBe("completed");
    expect(storage.get_operation(operation_id)).toMatchObject({ turn_id, phase: "running", execution_json: null });
    expect(storage.get_prompt_submission_by_operation(operation_id)).toMatchObject({ turn_id });
    worker.cleanup_terminal_scheduling();
    expect(storage.get_operation(operation_id)?.status).toBe("completed");
  } finally {
    release.resolve();
    await join();
  }
  expect(storage.get_operation(operation_id)?.status).toBe("completed");
  expect(JSON.parse(storage.get_operation(operation_id)!.result_json)).toMatchObject({ accepted: true, threadId: "thread" });
  expect(storage.get_operation_scheduling(operation_id)?.queue_status).toBe("completed");
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
});

it("holds an unacknowledged turn/start across recovery and binds only its late RPC receipt", async () => {
  const { client, storage, worker, makeWorker, submit, join } = setup({ inherit_permissions: true });
  const id = submit("hold start receipt", { timeout_seconds: 1 });
  const status = () => client.operations.codex_get_operation_status({ operation_id: id });
  worker.schedule_startable_operations();
  await join();
  expect(status()).toMatchObject({
    status: "running", phase: "recovery_pending", turnId: null, pollRecommended: true,
    executionObservation: { state: "unknown", currentStatus: null, reason: "turn_receipt_missing" },
    slotState: { claimed: true }, reconciliationState: { trustedTerminal: false },
  });
  const peer = makeWorker();
  peer.schedule_startable_operations();
  expect(peer.active_operations().map(row => row.operation_id)).toEqual([id]);
  expect(peer.service.app_server).toBeNull();
  expect(storage.list_resource_locks({ operation_id: id }).length).toBeGreaterThan(0);
  expect(submit("hold start receipt", { timeout_seconds: 1 })).toBe(id);
  expect(storage.get_operation(id)?.attempt_count).toBe(1);
  const app = worker.service.app_server!;
  await app.request("release/receipt", {}, 2);
  expect(status()).toMatchObject({
    status: "completed", turnId: expect.any(String), finalReport: { text: "late receipt, one turn" },
    reconciliationState: { trustedTerminal: true }, slotState: { claimed: false },
  });
  expect(storage.get_prompt_submission_by_operation(id)?.status).toBe("completed");
  expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
});

it("holds an unacknowledged review until its matching detached receipt, even across a peer restart", async () => {
  const { client, storage, worker, makeWorker, join, project_id } = setup({ inherit_permissions: true });
  const args = { project_id, target_type: "custom", instructions: "hold review receipt",
    delivery: "detached", timeout_seconds: 1, client_request_id: "one-review" };
  const { reviewOperationId: id, workflowId } = client.reviews.codex_start_review_workflow(args);
  const status = () => client.operations.codex_get_operation_status({ operation_id: id });
  worker.schedule_startable_operations();
  await join();
  expect(status()).toMatchObject({
    status: "running", phase: "recovery_pending", turnId: null, pollRecommended: true,
    executionObservation: { state: "unknown", currentStatus: null, reason: "review_receipt_missing" },
    slotState: { claimed: true }, reconciliationState: { trustedTerminal: false },
  });
  const peer = makeWorker();
  peer.schedule_startable_operations();
  expect(peer.active_operations().map(row => row.operation_id)).toEqual([id]);
  expect(client.reviews.codex_start_review_workflow(args)).toMatchObject({
    workflowId, phase: "recovery_pending", reviewOperationId: id, pollRecommended: true,
  });
  expect(storage.get_operation(id)?.attempt_count).toBe(1);
  const app = worker.service.app_server!;
  await app.request("release/receipt", {}, 2);
  await app.request("release/receipt", {}, 2);
  expect(status()).toMatchObject({
    status: "completed", threadId: "detached", turnId: "review-turn",
    finalReport: { text: "No findings." }, slotState: { claimed: false }, reconciliationState: { trustedTerminal: true },
  });
  expect(storage.get_workflow(workflowId)).toMatchObject({
    review_source_thread_id: "thread", review_thread_id: "detached", review_turn_id: "review-turn",
  });
  expect(storage.list_workflow_events(workflowId).filter(row => row.event_type === "review_started")).toHaveLength(1);
});

it("never substitutes the source for an unidentified detached review thread", async () => {
  const { client, storage, worker, join, project_id } = setup();
  const { reviewOperationId: id, workflowId } = client.reviews.codex_start_review_workflow({
    project_id, target_type: "uncommitted_changes", delivery: "detached",
  });
  worker.schedule_startable_operations();
  await join();
  // The receipt contains only a turn id. The subsequent event is genuine
  // evidence about another thread, not proof of this operation's binding.
  await worker.service.app_server!.request("finish detached review", {}, 2);
  expect(client.operations.codex_get_operation_status({ operation_id: id })).toMatchObject({
    phase: "recovery_pending", turnId: null, slotState: { claimed: true },
    executionObservation: { state: "unknown", currentStatus: null, reason: "review_receipt_missing" },
    reviewState: { accepted: false, sourceThreadId: "thread", reviewThreadId: null, reviewTurnId: null },
  });
  expect(storage.get_workflow(workflowId)).toMatchObject({ review_thread_id: null, review_turn_id: null });
  expect(storage.get_tracked_turn("review")).toMatchObject({ thread_id: "detached", status: "completed" });
});

it("does not let a resumed dispatcher reopen its successor's unacknowledged turn/start", async () => {
  const { worker, makeWorker, storage, submit, join } = setup({ inherit_permissions: true });
  const successor = makeWorker();
  const operation_id = submit("hold start receipt", { timeout_seconds: 1 });
  const ready = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const app = await worker.service.app();
  vi.spyOn(worker.service, "app").mockImplementationOnce(async () => {
    ready.resolve();
    await resume.promise;
    return app;
  });
  worker.schedule_startable_operations();
  let held;
  try {
    await ready.promise;
    storage.update_operation(operation_id, { lease_expires_at: future_iso(-1) });
    successor.schedule_startable_operations();
    await successor.service.operation_tasks.get(operation_id)!.promise;
    held = storage.get_operation(operation_id)!;
    expect(held).toMatchObject({ status: "running", phase: "recovery_pending", lease_owner: null, attempt_count: 2 });
  } finally {
    resume.resolve();
    await join();
  }
  expect(storage.get_operation(operation_id)).toEqual(held);
  expect(storage.list_startable_operations({ now: now_iso() })).toHaveLength(0);
  expect(storage.list_app_server_events().filter(e => e.method === "thread/start")).toHaveLength(1);
  expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
  await successor.service.app_server!.request("release/receipt", {}, 2);
  successor.cleanup_terminal_scheduling();
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "completed", attempt_count: 2 });
});

it("distinguishes a matched turn/start refusal from a lost receipt", async () => {
  const { client, worker, submit, join } = setup();
  const operation_id = submit("reject start");
  worker.schedule_startable_operations();
  await join();
  expect(await client.call("codex_get_operation_status", { operation_id })).toMatchObject({
    status: "failed", phase: "failed", lastError: "Rejected prompt.", attemptCount: 1,
    pollRecommended: false, slotState: { claimed: false },
  });
});

it.skipIf(process.platform === "win32")("observes app-server SIGKILL despite healthy worker heartbeats and inherited tool stdout", async () => {
  const { client, storage, worker, submit, join } = setup();
  const operation_id = submit("tool holds stdout");
  const status = () => client.call("codex_get_operation_status", { operation_id });
  worker.schedule_startable_operations();
  await join();
  expect(await status()).toMatchObject({ status: "running" });
  const child = worker.service.app_server!.process!;
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  expect(await exit).toEqual([null, "SIGKILL"]);
  expect(child.stdout.readableEnded).toBe(false);
  await vi.waitFor(async () => {
    worker.heartbeat({ role: "worker", status: "running", last_error: null });
    expect(storage.get_worker(worker.worker_id)).toMatchObject({ status: "running", last_error: null });
    expect((await status()).status).toBe("unknown_after_app_server_exit");
  }, { timeout: 1500 });
  expect(await status()).toMatchObject({
    reconciliationState: { trustedTerminal: false },
    executionObservation: {
      state: "unknown", currentStatus: null, process: { state: "exited", exitCode: null, signal: "SIGKILL" },
    },
  });
  expect(worker.active_operations()).toHaveLength(0);
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
});

it("counts scheduled slots before RPC acceptance and permits steering the one active turn at capacity", async () => {
  const { worker, storage, submit, join, client, makeWorker } = setup({ max_active_turns_global: 1 });
  const first = submit("original");
  worker.schedule_startable_operations();
  worker.heartbeat({ status: "running", role: "worker", last_error: null });
  const other = submit("concurrent", { worker_admission: "require_compatible" });
  worker.schedule_startable_operations();
  expect(storage.get_operation_scheduling(other)).toMatchObject({ queue_status: "queued", queued_reason: "global_slot_limit" });
  expect(client.operations.codex_get_operation_status({ operation_id: other })).toMatchObject({
    queueState: { queuedReason: "global_slot_limit", workerCompatibility: { compatibleWorkerAvailable: true } },
    nextRecommendedAction: "wait_for_worker_slot", slotState: { claimed: false },
  });
  await join();
  expect(worker.active_operations().map(row => row.operation_id)).toEqual([first]);
  const target = storage.get_operation(first)!;
  const steered = client.operations.codex_submit_task({
    operation_type: "steer_turn", thread_id: target.thread_id, expected_turn_id: target.turn_id, message: "follow up",
  });
  const controls = async (operation_id: string, steer_operation_id?: string) =>
    (await client.call("codex_get_operation_status", { operation_id, include_controls: true, steer_operation_id })).controls;
  expect(await controls(first)).toMatchObject({ commands: [], steers: [{
    operationId: steered.operationId, status: "queued", claimedAt: null, steerState: { accepted: false, dispatchingAt: null },
  }] });
  expect(await controls(other, steered.operationId)).toEqual({ commands: [], steers: [], truncated: false });
  const peer = makeWorker();
  peer.schedule_startable_operations();
  expect(peer.service.operation_tasks.has(steered.operationId)).toBe(false);
  expect(storage.get_operation(steered.operationId)).toMatchObject({ status: "queued", lease_owner: null });
  worker.schedule_startable_operations();
  const claim = JSON.parse(storage.get_operation_scheduling(steered.operationId)?.slot_claim_json);
  expect(claim).toMatchObject({ claimed: false, controlOperation: true, operationType: "steer_turn", lockKeys: [] });
  expect(worker.active_operations()).toHaveLength(1);
  await join();
  expect(storage.get_operation(steered.operationId)).toMatchObject({ turn_id: target.turn_id, attempt_count: 1 });
  const receipt = await controls(first, steered.operationId);
  expect(receipt).toMatchObject({ commands: [], steers: [{
    operationId: steered.operationId, status: "running", claimedAt: expect.any(String), startedAt: expect.any(String),
    steerState: { accepted: true, dispatchingAt: expect.any(String), sentAt: expect.any(String), acknowledgedAt: expect.any(String) },
  }] });
  expect(JSON.stringify(receipt)).not.toContain("follow up");
  storage.update_operation(steered.operationId, { app_server_generation: target.app_server_generation + 1 });
  expect((await controls(first)).steers).toEqual([]);
  expect(storage.get_operation(other)?.attempt_count).toBe(0);
});

it("enforces project, agent, thread and Pi slot limits but ignores stale running rows", () => {
  const { worker, add } = setup({
    max_active_turns_global: 5, max_active_turns_per_agent: 1, max_active_turns_per_project: 1, max_active_turns_per_thread: 1,
  });
  add("stale", { status: "running", turn_id: "missing" });
  add("pi", { status: "running", turn_id: "pi:pi", thread_id: "pi:id" }, { runner: "pi_rpc" });
  expect(worker.active_operations().map(row => row.operation_id)).toEqual(["pi"]);
  expect(worker.can_start_operation(add("p")).reason).toBe("project_slot_limit");
  expect(worker.can_start_operation(add("a", { project_id: "different" })).reason).toBe("agent_slot_limit");
  const thread = add("t", { project_id: "different" }, { _resolved_thread_id: "pi:id" }, [], "b");
  expect(worker.can_start_operation(thread).reason).toBe("thread_slot_limit");
  const fork = add("fork", { operation_type: "fork_thread" }, { source_thread_id: "pi:id" });
  expect(worker.can_start_operation(fork)).toMatchObject({ allowed: true, slotClaim: { claimed: false } });
  expect(worker.can_start_operation(add("free", { project_id: "different" }, {}, [], "b")).allowed).toBe(true);
});

it("serializes broad writes and overlapping resource keys and lets disjoint writes run", () => {
  const { worker, add, storage } = setup({ inherit_permissions: false });
  const write = { sandbox: "workspace-write" };
  const lock = (row: Payload) => {
    const decision = worker.can_start_operation(row);
    expect(decision.allowed).toBe(true);
    storage.replace_resource_locks_for_operation({ operation_id: row.operation_id, locks: decision.locks });
  };
  lock(add("broad", {}, write));
  const inherited = add("resume", { operation_type: "send_message", thread_id: "existing" }, { sandbox: "respect_existing" });
  expect(worker.can_start_operation(inherited).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("also", {}, write)).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("scoped", {}, write, ["one"])).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("read", {}, { sandbox: "read-only" })).allowed).toBe(true);
  storage.release_resource_locks_for_operation("broad");
  lock(inherited);
  expect(worker.can_start_operation(add("overlap", {}, write, ["one"])).reason).toBe("resource_lock_conflict");
  storage.release_resource_locks_for_operation("resume");
  lock(add("file", {}, write, ["one", "./one"]));
  expect(worker.can_start_operation(add("unscoped", {}, write)).reason).toBe("resource_lock_conflict");
  expect(storage.list_resource_locks({ operation_id: "file" })).toHaveLength(1);
  expect(worker.can_start_operation(add("same", {}, write, ["one"])).reason).toBe("resource_lock_conflict");
  lock(add("other", {}, write, ["two"]));
  expect(worker.can_start_operation(add("safe", {}, { sandbox: "read-only" }, ["one"])).allowed).toBe(true);
});

it("resolves directory links when comparing project resource keys", () => {
  const { worker, add, storage, project } = setup({ max_active_write_turns_per_project: 2 });
  const write = { sandbox: "workspace-write" };
  mkdirSync(join(project, "src"));
  symlinkSync(join(project, "src"), join(project, "alias"), "junction");
  const first = add("first", {}, write, ["src/worker.ts"]);
  storage.replace_resource_locks_for_operation({ operation_id: "first", locks: worker.can_start_operation(first).locks });
  expect(worker.can_start_operation(add("second", {}, write, ["alias/worker.ts"])).reason).toBe("resource_lock_conflict");
});

it("keeps resource scopes project-relative across worker directories, path aliases and lock recovery", () => {
  const { worker, add, storage, project, project_id } = setup({ max_active_write_turns_per_project: 2 });
  const write = { sandbox: "workspace-write" };
  mkdirSync(join(project, "src"));
  // src exists in the worker's checkout too. Its files must not define the operation's scope.
  const first = add("first", {}, write, ["src/worker.ts"]);
  const held = worker.can_start_operation(first).locks;
  storage.replace_resource_locks_for_operation({ operation_id: "first", locks: held });
  storage.update_operation_scheduling("first", { queue_status: "scheduled", queued_reason: null, updated_at: now_iso() });
  writeFileSync(join(project, "src", "worker.ts"), "");
  const aliases = [join(project, "src", "worker.ts"), "./src/worker.ts"];
  if (process.platform === "win32") aliases.push(join("SRC", "WORKER.TS"));
  for (const [index, alias] of aliases.entries()) {
    const other = add("alias" + index, {}, write, [alias]);
    expect(worker.can_start_operation(other).reason).toBe("resource_lock_conflict");
  }
  const same = add("same", {}, write, ["src/worker.ts"]);
  // Earlier workers resolved relative keys against their own working directory.
  storage.replace_resource_locks_for_operation({
    operation_id: "first", locks: [{ ...held[0], lock_key: `resource:${project_id}:src/worker.ts:write` }],
  });
  expect(worker.can_start_operation(same).reason).toBe("resource_lock_conflict");
  storage.release_resource_locks_for_operation("first");
  expect(worker.can_start_operation(same).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("other", {}, write, ["src/other.ts"])).allowed).toBe(true);
});

it.each(["Acme Corp", "Acme  Corp"])("keeps submitted absolute and relative scopes exclusive under %s", name => {
  const { worker, submit, storage, project } = setup({ max_active_write_turns_per_project: 2 });
  const cwd = join(project, name);
  mkdirSync(join(cwd, "src"), { recursive: true });
  const fields = { cwd, sandbox: "workspace-write" };
  const first = submit("edit the implementation", { ...fields, resource_keys: ["src/p.ts"] });
  const absolute = submit("audit the cache", { ...fields, resource_keys: [join(cwd, "src", "p.ts")] });
  const disjoint = submit("update tests", { sandbox: "workspace-write", resource_keys: ["src/q.ts"] });
  const decision = (id: string) => worker.can_start_operation(storage.get_operation(id)!);
  const held = decision(first);
  expect(held.allowed).toBe(true);
  storage.replace_resource_locks_for_operation({ operation_id: first, locks: held.locks });
  expect(decision(absolute).reason).toBe("resource_lock_conflict");
  // Re-plan the persisted claim after lock expiry, even for a peer working from the project root.
  storage.update_operation_scheduling(first, { queue_status: "scheduled", queued_reason: null, updated_at: now_iso() });
  storage.release_resource_locks_for_operation(first);
  expect(decision(absolute).reason).toBe("resource_lock_conflict");
  expect(decision(disjoint).allowed).toBe(name === "Acme Corp");
});

it("retains the project lock when stored resource hints are malformed or unresolvable", () => {
  const { worker, project_id, project, config } = setup();
  const operation = { operation_type: "start_chat", project_id, cwd: project };
  const write = { sandbox: "workspace-write" };
  const malformed = ["{", "null", '["one", 1]', '[" "]', JSON.stringify([config.state_db_path + "/child"])];
  if (process.platform === "win32") malformed.push('["C:relative"]', '["/rooted-without-drive"]');
  for (const resource_keys_json of malformed) {
    expect(worker.locks_for_operation(operation, write, { resource_keys_json }))
      .toMatchObject([{ lock_key: `project:${project_id}:write` }]);
  }
});

it("counts scheduled writers once per project even if locks are lost and excludes the retrying operation", () => {
  const { worker, add, storage, makeWorker } = setup({ inherit_permissions: false });
  const write = { sandbox: "workspace-write" };
  const first = add("first", {}, write, ["one", "two"]);
  const second = add("second", {}, write, ["three"]);
  const markScheduled = (row: Payload, scheduler: CentralWorker) => {
    const decision = scheduler.can_start_operation(row);
    expect(decision.allowed).toBe(true);
    storage.replace_resource_locks_for_operation({ operation_id: row.operation_id, locks: decision.locks });
    storage.update_operation_scheduling(row.operation_id, {
      queue_status: "scheduled", queued_reason: null, updated_at: now_iso(), slot_claim: decision.slotClaim,
    });
  };
  markScheduled(first, worker);
  expect(worker.can_start_operation(first).allowed).toBe(true);
  expect(worker.can_start_operation(second).reason).toBe("write_project_slot_limit");
  expect(worker.can_start_operation(add("read", {}, { sandbox: "read-only" })).allowed).toBe(true);
  expect(worker.can_start_operation(add("other", { project_id: "other" }, write)).allowed).toBe(true);
  const two = makeWorker({ max_active_write_turns_per_project: 2 });
  markScheduled(second, two);
  storage.release_resource_locks_for_operation("first");
  expect(worker.can_start_operation(second).reason).toBe("write_project_slot_limit");
  expect(two.can_start_operation(second).allowed).toBe(true);
  expect(two.can_start_operation(add("third", {}, write, ["four"])).reason).toBe("write_project_slot_limit");
  expect(two.can_start_operation(add("overlap", {}, write, ["one"])).reason).toBe("resource_lock_conflict");
});

it.each([true, false])("recovers a scheduled turn's permissions after changing workers (inherited: %s)", inherit_permissions => {
  const { submit, storage, add, makeWorker } = setup({ inherit_permissions });
  const first = submit("work in the first scope", { sandbox: "read-only", resource_keys: ["one"] });
  storage.update_operation_scheduling(first, { queue_status: "scheduled", queued_reason: null, updated_at: now_iso() });
  const peer = makeWorker({ inherit_permissions: !inherit_permissions });
  const same = add("same", {}, { sandbox: "workspace-write" }, ["one"]);
  const disjoint = add("disjoint", {}, { sandbox: "workspace-write" }, ["two"]);
  expect(peer.can_start_operation(same).reason).toBe(inherit_permissions ? "resource_lock_conflict" : null);
  expect(peer.can_start_operation(disjoint).reason).toBe(inherit_permissions ? "write_project_slot_limit" : null);
});

it.each([
  ["workspaceWrite", "default", true],
  ["readOnly", "plan", true],
  ["readOnly", "default", false],
] as const)("uses the recovering worker's %s policy for %s requests without a sandbox", (type, mode, writes) => {
  const { submit, storage, makeWorker } = setup({ inherit_permissions: true });
  const peer = makeWorker({ inherit_permissions: false, default_sandbox_policy: { type }, default_approval_policy: "untrusted" });
  const planned = vi.spyOn(peer, "locks_for_operation");
  const first = submit("active writer", { resource_keys: ["one"] });
  storage.update_operation_scheduling(first, { queue_status: "scheduled", queued_reason: null, updated_at: now_iso() });
  for (const [key, reason] of [["one", "resource_lock_conflict"], ["two", "write_project_slot_limit"]]) {
    const id = submit("queued " + key, { resource_keys: [key], collaboration_mode: mode });
    const operation = storage.get_operation(id)!;
    expect(JSON.parse(operation.request_json)).not.toHaveProperty("sandbox");
    planned.mockClear();
    expect(peer.can_start_operation(operation).reason).toBe(writes ? reason : null);
    expect(planned.mock.calls[0][1]).toMatchObject({
      sandbox: writes ? "workspace-write" : "read-only", approval_policy: "untrusted",
    });
  }
});

it("does not assume a read-only override was applied during cross-config recovery", () => {
  const { worker, submit, storage, add, makeWorker } = setup({ inherit_permissions: false });
  const first = submit("recovered by an inheriting worker", { sandbox: "read-only", resource_keys: ["one"] });
  const peer = makeWorker({ inherit_permissions: true });
  const now = now_iso();
  expect(storage.acquire_operation_lease(first, {
    lease_owner: peer.worker_id, now, lease_expires_at: future_iso(60), allow_cross_config_recovery: true,
    worker_config_fingerprint: peer.service.config_fingerprint,
  })).not.toBeNull();
  storage.update_operation_scheduling(first, { queue_status: "scheduled", queued_reason: null, updated_at: now });
  expect(worker.can_start_operation(add("same", {}, { sandbox: "workspace-write" }, ["one"])).reason)
    .toBe("resource_lock_conflict");
});

it("keeps a live writer's scope exclusive after its lock TTL or a worker upgrade", () => {
  const { worker, add, storage } = setup({ max_active_write_turns_per_project: 2 });
  const write = { sandbox: "workspace-write" };
  const row = add("old", { operation_type: "send_message", thread_id: "existing", turn_id: "live", status: "running" },
    { sandbox: "respect_existing" }, ["one"]);
  storage.upsert_tracked_turn({
    turn_id: "live", thread_id: "existing", status: "running", started_at: now_iso(), updated_at: now_iso(),
  });
  // Legacy schedulers only held a thread lock here.
  storage.ensure_thread_active_lock_for_operation(row.operation_id, {
    thread_id: row.thread_id, project_id: row.project_id, worker_id: "old-worker",
    created_at: now_iso(), expires_at: future_iso(60),
  });
  const conflicting = add("same", {}, write, ["one"]);
  expect(worker.can_start_operation(conflicting).reason).toBe("resource_lock_conflict");
  storage.cleanup_resource_locks({ now: future_iso(90) });
  expect(worker.can_start_operation(conflicting).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("broad", {}, write)).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("disjoint", {}, write, ["two"])).allowed).toBe(true);
  storage.update_tracked_turn_status("live", { status: "completed", updated_at: now_iso() });
  expect(worker.can_start_operation(conflicting).allowed).toBe(true);
});

it("compares write-lock owners by exact project identity, including a missing project ID", () => {
  const { worker, add, storage, project, root } = setup();
  const write = { sandbox: "workspace-write" };
  const broad = add("broad", { project_id: "repo:a" }, write);
  storage.replace_resource_locks_for_operation({ operation_id: "broad", locks: worker.can_start_operation(broad).locks });
  expect(worker.can_start_operation(add("other", { project_id: "repo" }, write)).allowed).toBe(true);
  expect(worker.can_start_operation(add("other-file", { project_id: "repo" }, write, ["file"])).allowed).toBe(true);
  const fields = { project_id: null, cwd: project };
  const scoped = add("file", fields, write, ["one"]);
  storage.replace_resource_locks_for_operation({ operation_id: "file", locks: worker.can_start_operation(scoped).locks });
  expect(worker.can_start_operation(add("same", fields, write)).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("different", { ...fields, cwd: join(root, "other") }, write)).allowed).toBe(true);
});

it("blocks Pi writes across all resource hints without matching unrelated colon-prefixed project IDs", () => {
  const { worker, add, storage } = setup({ inherit_permissions: false });
  const codex = add("first", { project_id: "repo:a" }, { sandbox: "workspace-write" }, ["file"]);
  const pi = add("pi", { project_id: "repo" }, { runner: "pi_rpc" }, ["other"]);
  const same = add("same", { project_id: "repo:a" }, { runner: "pi_rpc" }, ["other"]);
  storage.replace_resource_locks_for_operation({ operation_id: "first", locks: worker.can_start_operation(codex).locks });
  expect(worker.can_start_operation(pi)).toMatchObject({ allowed: true, locks: [{ lock_key: "pi-project:repo:write" }] });
  expect(worker.can_start_operation(same).reason).toBe("resource_lock_conflict");
  storage.release_resource_locks_for_operation("first");
  storage.replace_resource_locks_for_operation({ operation_id: "same", locks: worker.can_start_operation(same).locks });
  expect(worker.can_start_operation(codex).reason).toBe("resource_lock_conflict");
  expect(worker.can_start_operation(add("read", { project_id: "repo:a" })).allowed).toBe(true);
});

it("skips disabled Pi, reserves expired Pi slots and bypasses Codex backpressure for independent Pi sessions", async () => {
  const { worker, makeWorker, add, storage } = setup({ max_app_server_pending_requests: 1 });
  const pi = { runner: "pi_rpc" };
  add("codex");
  const lost = add("expired", { attempt_count: 1, lease_owner: "missing", lease_expires_at: future_iso(-10),
    project_id: "lost", status: "running", thread_id: "pi:lost" }, pi);
  storage.replace_resource_locks_for_operation({ operation_id: "expired", locks: worker.locks_for_operation(lost, pi, {}) });
  add("pi", {}, pi);
  vi.spyOn(await worker.service.app(), "status_snapshot").mockReturnValue({ pendingRequests: 1 });
  worker.schedule_startable_operations();
  expect(storage.get_operation_scheduling("codex")?.queued_reason).toBe("app_server_backpressure");
  expect(storage.get_operation("pi")?.lease_owner).toBeNull();
  const enabled = makeWorker({ pi_binary_path: process.execPath });
  vi.spyOn(await enabled.service.app(), "status_snapshot").mockReturnValue({ pendingRequests: 1 });
  const dispatch = vi.spyOn(enabled.service.operations, "schedule_operation_if_needed").mockImplementation(() => {});
  enabled.schedule_startable_operations();
  expect(storage.get_operation("expired")).toMatchObject({ status: "running", phase: "recovery_pending", attempt_count: 1, lease_owner: null });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation_id: "pi" }));
  storage.cleanup_resource_locks({ now: future_iso(12 * 3600) });
  enabled.cleanup_terminal_locks();
  expect(storage.list_resource_locks({ operation_id: "expired" })).toHaveLength(2);
  expect(enabled.service.worker.codex_get_concurrency_status({}).activeOperations).toContainEqual(
    expect.objectContaining({ operationId: "expired" }));
  expect(enabled.can_start_operation(add("same", { project_id: "lost" }, pi)).allowed).toBe(false);
});

it("releases locks and scheduling for terminal, non-slot and inactive turns, not active Pi or Codex", () => {
  const { worker, storage, add } = setup();
  const rows = [
    add("terminal", { status: "completed" }), add("steer", { operation_type: "steer_turn" }),
    add("stale", { turn_id: "missing" }), add("live", { turn_id: "active" }),
    add("done", { turn_id: "done" }), add("pi", { turn_id: "pi:receipt", status: "running" }, { runner: "pi_rpc" }),
  ];
  for (const row of rows) {
    storage.ensure_thread_active_lock_for_operation(row.operation_id, {
      thread_id: row.operation_id, project_id: row.project_id, worker_id: worker.worker_id,
      created_at: now_iso(), expires_at: future_iso(120),
    });
  }
  for (const [turn_id, status] of [["active", "waiting_for_user_input"], ["done", "completed"]]) {
    storage.upsert_tracked_turn({ turn_id, thread_id: "thread", status, started_at: now_iso(), updated_at: now_iso() });
  }
  for (const queue_status of ["scheduled", "running", "blocked"]) {
    add(queue_status, { status: "completed" });
    storage.update_operation_scheduling(queue_status, { queue_status, queued_reason: null, updated_at: now_iso() });
  }
  worker.cleanup_terminal_scheduling();
  expect(storage.list_resource_locks({ operation_id: "terminal" })).toEqual([]);
  worker.cleanup_terminal_locks();
  expect(storage.list_resource_locks().map(row => row.operation_id).sort()).toEqual(["live", "pi"]);
  for (const operation_id of ["terminal", "scheduled", "running"]) {
    expect(storage.get_operation_scheduling(operation_id)).toMatchObject({ queue_status: "completed", queued_reason: null });
  }
  expect(storage.get_operation_scheduling("blocked")?.queue_status).toBe("blocked");
});

it("reclaims an expired scheduling slot but never releases a peer's live lease", async () => {
  const { worker, storage, submit, join } = setup({ max_active_turns_global: 1 });
  const operation_id = submit("recover");
  storage.update_operation_scheduling(operation_id, {
    queue_status: "scheduled", worker_id: "peer", queued_reason: null, updated_at: now_iso(),
  });
  storage.update_operation(operation_id, { lease_owner: "peer", lease_expires_at: future_iso(60) });
  worker.schedule_startable_operations();
  expect(worker.service.operation_tasks.size).toBe(0);
  expect(storage.get_operation(operation_id)?.lease_owner).toBe("peer");
  storage.update_operation(operation_id, { lease_expires_at: future_iso(-60) });
  worker.schedule_startable_operations();
  expect(storage.get_operation(operation_id)?.lease_owner).toBe(worker.worker_id);
  await join();
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "running", attempt_count: 1, lease_owner: null });
});

it("releases unstarted claims immediately on shutdown but never clears a peer's replacement lease", async () => {
  const { worker, submit, storage, makeWorker } = setup();
  const first = submit("abort before dispatch", { sandbox: "workspace-write" });
  worker.schedule_startable_operations();
  expect(storage.get_operation(first)?.lease_owner).toBe(worker.worker_id);
  expect(storage.list_resource_locks({ operation_id: first })).toHaveLength(1);
  await worker.service.close();
  expect(storage.get_operation(first)).toMatchObject({ attempt_count: 0, status: "queued", lease_owner: null });
  expect(storage.get_operation_scheduling(first)).toMatchObject({ queue_status: "queued", queued_reason: "waiting_for_worker" });
  expect(storage.list_resource_locks({ operation_id: first })).toHaveLength(0);

  const other = makeWorker();
  other.schedule_startable_operations();
  expect(storage.get_operation(first)?.lease_owner).toBe(other.worker_id);
  storage.update_operation(first, { lease_owner: "new-owner", lease_expires_at: future_iso(60) });
  await other.service.close();
  expect(storage.get_operation(first)).toMatchObject({ attempt_count: 0, lease_owner: "new-owner" });
  expect(storage.get_operation_scheduling(first)?.queue_status).toBe("scheduled");
  expect(storage.list_resource_locks({ operation_id: first })).toHaveLength(1);
});

it("atomically claims commands, persists capability snapshots and returns worker errors", async () => {
  const { client, worker, makeWorker, storage } = setup();
  const other = makeWorker();
  const command = await client.call("codex_get_runtime_capabilities", { refresh: true });
  await Promise.all([worker.process_worker_commands(), other.process_worker_commands()]);
  const result = client.worker.codex_get_worker_command_status({ command_id: command.commandId });
  expect(result).toMatchObject({ status: "completed", workerId: worker.worker_id, pollRecommended: false });
  expect(storage.get_latest_status_snapshot("runtime_capabilities")?.expires_at).toBeTruthy();
  expect((await client.call("codex_get_runtime_capabilities", {})).cacheState.source).toBe("worker_status_snapshot");
  expect(other.service.app_server).toBeNull();
  const missing = await client.call("codex_answer_pending_interaction", { interaction_id: "gone" });
  await worker.process_worker_commands();
  expect(storage.get_worker_command(missing.commandId)).toMatchObject({ status: "failed", last_error: expect.any(String) });
  const denied = client.enqueue_worker_command("codex_submit_task", {});
  await worker.process_worker_commands();
  expect(storage.get_worker_command(denied.commandId)).toMatchObject({ status: "failed", last_error: expect.stringContaining("Unsupported") });
});

it("routes interrupts and answers by the owned app-server generation, including past a page of foreign commands", async () => {
  const { worker, client, makeWorker, submit, join, storage } = setup();
  const peer = makeWorker();
  const operation_id = submit("approve");
  worker.schedule_startable_operations();
  await join();
  const owner = worker.service.app_server!;
  const other = await peer.service.app();
  expect(other.process_generation).not.toBe(owner.process_generation);
  const [interaction] = storage.list_pending_interactions({ status: "pending" });
  const answer = await client.call("codex_answer_pending_interaction", {
    interaction_id: interaction.interaction_id, decision: "decline",
  });
  expect(answer).toMatchObject({ status: "queued", commandId: expect.any(String) });
  const controls = async (id: string) => (await client.call("codex_get_operation_status", { operation_id: id, include_controls: true })).controls;
  expect(await controls(operation_id)).toMatchObject({ commands: [{
    commandId: answer.commandId, status: "queued", interactionId: interaction.interaction_id,
    interactionStatus: "pending", result: {}, delivery: {},
  }] });
  await peer.process_worker_commands();
  expect(storage.get_worker_command(answer.commandId)?.status).toBe("queued");
  await worker.process_worker_commands();
  expect(storage.get_worker_command(answer.commandId)).toMatchObject({ status: "completed", worker_id: worker.worker_id });
  await vi.waitFor(() => expect(client.operations.codex_get_operation_status({ operation_id }).status).toBe("completed"));
  const answered = await controls(operation_id);
  expect(answered).toMatchObject({ commands: [{
    operationId: operation_id, commandId: answer.commandId, status: "completed", interactionId: interaction.interaction_id,
    interactionStatus: "answered", result: { answered: true }, resolvedAt: expect.any(String),
    delivery: { claimedAt: expect.any(String), dispatchingAt: expect.any(String), sentAt: expect.any(String) },
  }] });
  expect(JSON.stringify(answered)).not.toMatch(/decline|prompt|raw_response|params|messages|riskSummary/i);
  expect(answered.commands[0].delivery).not.toHaveProperty("acknowledgedAt");
  const second = submit("render");
  worker.schedule_startable_operations();
  await join();
  const commands = await Promise.all(Array.from({ length: 10 }, () =>
    client.call("codex_interrupt_turn", { operation_id: second })));
  const next = await client.call("codex_answer_pending_interaction", { interaction_id: "not-present" });
  await peer.process_worker_commands();
  expect(storage.get_worker_command(next.commandId)).toMatchObject({ status: "failed", worker_id: peer.worker_id });
  for (const { commandId } of commands) expect(storage.get_worker_command(commandId)?.status).toBe("queued");
  await worker.process_worker_commands();
  for (const { commandId } of commands) expect(storage.get_worker_command(commandId))
    .toMatchObject({ status: "completed", worker_id: worker.worker_id });
  expect(client.operations.codex_get_operation_status({ operation_id: second })).toMatchObject({
    status: "interrupted", reconciliationState: { trustedTerminal: true }, slotState: { claimed: false },
  });
  const interrupted = await controls(second);
  expect(interrupted.commands).toHaveLength(10);
  expect(interrupted.commands.at(-1)).toMatchObject({
    commandId: commands[0].commandId, status: "completed", result: { interrupted: true, terminalConfirmed: true },
    delivery: { claimedAt: expect.any(String), sentAt: expect.any(String), acknowledgedAt: expect.any(String) },
  });
  expect(await controls(operation_id)).toEqual(answered);
  expect(storage.get("SELECT count(*) AS n FROM app_server_events WHERE method = 'turn/interrupt'")?.n).toBe(1);
});

it("expires a lost owner's queued or claimed interruption without replaying it or freeing a live slot", async () => {
  const { worker, client, makeWorker, submit, join, storage } = setup();
  const peer = makeWorker();
  const operation_id = submit("render");
  worker.schedule_startable_operations();
  await join();
  const call = vi.spyOn(worker.service.app_server!, "turn_interrupt");
  for (const status of ["queued", "running"]) {
    const { commandId } = await client.call("codex_interrupt_turn", { operation_id, timeout_seconds: 1 });
    storage.run("UPDATE codex_worker_commands SET status = ?, created_at = ?, worker_id = ? WHERE command_id = ?",
      [status, future_iso(-5), status === "running" ? worker.worker_id : null, commandId]);
    await peer.process_worker_commands();
    await worker.process_worker_commands();
    expect(client.worker.codex_get_worker_command_status({ command_id: commandId })).toMatchObject({
      status: "timed_out", commandTimedOut: true, pollRecommended: false,
    });
    expect(client.operations.codex_get_operation_status({ operation_id })).toMatchObject({
      status: "running", slotState: { claimed: true }, reconciliationState: { trustedTerminal: false },
    });
  }
  expect(call).not.toHaveBeenCalled();
  expect(peer.service.app_server).toBeNull();
});

it("does not claim a control in the gap between a Pi lease and startup, or after a lease transfer", async () => {
  const { worker, client, storage, add } = setup();
  const operation_id = "before-pi-start";
  add(operation_id, { lease_owner: worker.worker_id }, { runner: "pi_rpc" });
  worker.service.operation_tasks.set(operation_id, { controller: new AbortController(), promise: Promise.resolve() });
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id });
  expect(worker.tick_worker_commands()).toEqual([]);
  storage.update_operation(operation_id, { status: "starting_turn", attempt_count: 1, lease_owner: "successor" });
  expect(worker.tick_worker_commands()).toEqual([]);
  expect(storage.get_worker_command(commandId)).toMatchObject({ status: "queued", worker_id: null });
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "starting_turn", lease_owner: "successor" });
});

it("keeps daemon controls moving on later ticks while an independent interrupt is still on the wire", async () => {
  const { client, worker, submit, join, storage } = setup({ max_active_turns_global: 1 });
  const operation_id = submit("interrupt timeout");
  worker.schedule_startable_operations();
  await join();
  const app = worker.service.app_server!;
  const { commandId: slow } = await client.call("codex_interrupt_turn", { operation_id, timeout_seconds: 60 });
  const daemon = new CentralWorker(worker.service, { interval_seconds: 0.1 });
  const state = (command_id: string) => client.worker.codex_get_worker_command_status({ command_id });
  const running = daemon.run_forever();
  try {
    await vi.waitFor(() => expect(state(slow).delivery.sentAt).toBeTruthy(), { timeout: 3000 });
    const second = submit("queued behind the occupied slot");
    const { commandId: fast } = await client.call("codex_interrupt_turn", { operation_id: second });
    const { interaction_id } = app.interactions.create({
      method: COMMAND_APPROVAL_METHOD, params: {}, app_server_request_id: 42,
      timeout_seconds: 30, process_generation: app.process_generation,
    });
    const { commandId: reply } = await client.call("codex_answer_pending_interaction", { interaction_id, decision: "decline" });
    await vi.waitFor(() => {
      expect(state(fast)).toMatchObject({ status: "completed", result: { interrupted: true } });
      expect(state(reply)).toMatchObject({ status: "completed", result: { answered: true } });
    }, { timeout: 5000 });
    expect(await app.interactions.wait_for_response(interaction_id, { timeout_seconds: 2 })).toEqual({ decision: "decline" });
    expect(state(slow)).toMatchObject({ status: "running", delivery: {
      claimedAt: expect.any(String), dispatchingAt: expect.any(String), sentAt: expect.any(String),
    } });
    expect(storage.get_operation(operation_id)?.status).toBe("running");
  } finally {
    daemon.stop();
    await running;
  }
  expect(state(slow)).toMatchObject({ status: "unknown", pollRecommended: false, delivery: { reason: "worker_stopped" } });
  expect(state(slow).delivery.acknowledgedAt).toBeUndefined();
});

it("limits live command RPCs even when many different turns are eligible", async () => {
  const { client, worker, submit, join, storage, project, project_id } = setup();
  submit("interrupt timeout");
  worker.schedule_startable_operations();
  await join();
  const app = worker.service.app_server!;
  for (let i = 0; i < 7; i++) {
    const ids = { thread_id: "thread-" + i, turn_id: "synthetic-" + i };
    storage.upsert_tracked_turn({ ...ids, status: "running", project_id, project_path: project,
      process_generation: app.process_generation, started_at: now_iso(), updated_at: now_iso() });
    await client.call("codex_interrupt_turn", ids);
  }
  try {
    expect(worker.tick_worker_commands()).toHaveLength(4);
    expect(worker.tick_worker_commands()).toHaveLength(0);
    await vi.waitFor(() => {
      expect(storage.list_app_server_events().filter(row => row.method === "turn/interrupt")).toHaveLength(4);
    }, { timeout: 3000 });
    expect(storage.list_worker_commands({ status: "running" })).toHaveLength(4);
    expect(storage.list_worker_commands({ status: "queued" })).toHaveLength(3);
  } finally {
    worker.stop();
    await worker.drain_worker_commands();
  }
  expect(storage.list_worker_commands({ status: "unknown" })).toHaveLength(4);
});

it.each([
  { operation_id: "first" },
  { operation_id: " \tfirst\n" },
  { operation_id: "first", turn_id: "" },
])("preserves FIFO across scan pages and operation-to-turn aliases for %j, then discards a terminal turn's answer", async args => {
  const { client, worker, storage, add, project, project_id } = setup();
  const app = await worker.service.app();
  const generation = app.process_generation;
  const ids = { thread_id: "thread", turn_id: "live" };
  const register = (turn_id: string, process_generation: number) => storage.upsert_tracked_turn({
    thread_id: "thread", turn_id, process_generation, project_id, project_path: project,
    status: "running", started_at: now_iso(), updated_at: now_iso(),
  });
  add("first");
  const first = await client.call("codex_interrupt_turn", args);
  storage.update_operation("first", { lease_owner: worker.worker_id });
  register("foreign", generation + 1);
  for (let i = 0; i < 63; i++) await client.call("codex_interrupt_turn", { ...ids, turn_id: "foreign" });
  register("live", generation);
  const { interaction_id } = app.interactions.create({
    method: COMMAND_APPROVAL_METHOD, params: { threadId: ids.thread_id, turnId: ids.turn_id },
    app_server_request_id: 1, process_generation: generation, timeout_seconds: 30,
  });
  const second = await client.call("codex_answer_pending_interaction", { interaction_id, decision: "decline" });
  const independent = await client.call("codex_answer_pending_interaction", { interaction_id: "missing" });
  expect(worker.tick_worker_commands()).toEqual([]);
  // The first page didn't own a receipt yet. It must now serialize with
  // the approval even though that command is on a different scan page.
  storage.update_operation("first", { ...ids, status: "running", phase: "running", attempt_count: 1,
    app_server_generation: generation, lease_owner: null });
  await Promise.all(worker.tick_worker_commands());
  expect(storage.get_worker_command(independent.commandId)?.status).toBe("failed");
  expect(storage.get_worker_command(second.commandId)?.status).toBe("queued");
  await Promise.all(worker.tick_worker_commands());
  await Promise.all(worker.tick_worker_commands());
  const state = (command_id: string) => client.worker.codex_get_worker_command_status({ command_id });
  expect(state(first.commandId)).toMatchObject({ status: "completed", result: { interrupted: true } });
  expect(state(second.commandId)).toMatchObject({ status: "failed", delivery: { reason: "turn_terminal" } });
  expect(storage.get_pending_interaction(interaction_id)?.response_json).toBeNull();
  expect(storage.list_worker_commands({ status: "queued", limit: 100 })).toHaveLength(63);
});

it("uses only the remaining deadline and retains late matching ACK evidence without dispatching a duplicate", async () => {
  const { client, worker, submit, join, storage } = setup();
  const operation_id = submit("interrupt late ack");
  worker.schedule_startable_operations();
  await join();
  const app = worker.service.app_server!;
  const state = (command_id: string) => client.worker.codex_get_worker_command_status({ command_id });
  const { commandId: original } = await client.call("codex_interrupt_turn", { operation_id, timeout_seconds: 60 });
  storage.run("UPDATE codex_worker_commands SET created_at = ? WHERE command_id = ?", [future_iso(-50), original]);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const running = worker.process_worker_commands();
    await vi.waitFor(() => expect(state(original).delivery.sentAt).toBeTruthy(), { timeout: 3000 });
    await vi.advanceTimersByTimeAsync(10_100);
    await running;
    expect(state(original)).toMatchObject({ status: "timed_out", delivery: { reason: "deadline_elapsed" } });
    expect(state(original).delivery.acknowledgedAt).toBeUndefined();
    expect(app.status_snapshot().pendingRequests).toBe(0);
  } finally { vi.useRealTimers(); }
  const { commandId: duplicate } = await client.call("codex_interrupt_turn", { operation_id });
  await worker.process_worker_commands();
  expect(state(duplicate)).toMatchObject({ status: "unknown", delivery: { reason: "already_requested" } });
  expect(state(duplicate).delivery.dispatchingAt).toBeUndefined();
  await app.request("release/receipt", {}, 2);
  expect(state(original)).toMatchObject({ status: "timed_out", delivery: { acknowledgedAt: expect.any(String) } });
  expect(await client.call("codex_get_operation_status", { operation_id, include_controls: true })).toMatchObject({
    status: "running", reconciliationState: { trustedTerminal: false }, controls: { commands: [
      { commandId: duplicate, status: "unknown", delivery: { reason: "already_requested" } },
      { commandId: original, status: "timed_out", delivery: { acknowledgedAt: expect.any(String), reason: "deadline_elapsed" } },
    ] },
  });
  expect(state(original).delivery.rejectedAt).toBeUndefined();
  expect(state(duplicate).delivery.acknowledgedAt).toBeUndefined();
  expect(storage.list_app_server_events().filter(row => row.method === "turn/interrupt")).toHaveLength(1);
  expect(client.operations.codex_get_operation_status({ operation_id })).toMatchObject({
    status: "running", slotState: { claimed: true }, reconciliationState: { trustedTerminal: false },
  });
});

it.each([["exit", "unknown"], ["rejected", "failed"]])("distinguishes a real interrupt %s from a timeout or confirmation",
  async (mode, expected) => {
    const { client, worker, submit, join } = setup();
    const operation_id = submit("interrupt " + mode);
    worker.schedule_startable_operations();
    await join();
    const { commandId } = await client.call("codex_interrupt_turn", { operation_id });
    await worker.process_worker_commands();
    const command = client.worker.codex_get_worker_command_status({ command_id: commandId });
    expect(command).toMatchObject({ status: expected, commandTimedOut: false, delivery: { sentAt: expect.any(String) } });
    expect(command.delivery.acknowledgedAt).toBeUndefined();
    expect(!!command.delivery.rejectedAt).toBe(mode === "rejected");
  });

it("persists a matching command ACK after a real writer unlocks without replaying the interrupt", async () => {
  const { client, worker, submit, join, storage } = setup();
  const operation_id = submit("interrupt late ack");
  worker.schedule_startable_operations();
  await join();
  const app = worker.service.app_server!;
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id });
  const state = () => client.worker.codex_get_worker_command_status({ command_id: commandId });
  const running = worker.process_worker_commands();
  const writer = new DatabaseSync(storage.path);
  try {
    await vi.waitFor(() => expect(state().delivery.sentAt).toBeTruthy(), { timeout: 3000 });
    writer.exec("BEGIN IMMEDIATE");
    await app.request("release/receipt", {}, 4);
    expect(app.has_pending_receipts).toBe(true);
    expect(state().status).toBe("running");
    expect(state().delivery.acknowledgedAt).toBeUndefined();
  } finally {
    writer.close();
    await running;
  }
  expect(state()).toMatchObject({ status: "completed", result: { terminalConfirmed: false, requestAccepted: true },
    delivery: { sentAt: expect.any(String), acknowledgedAt: expect.any(String) } });
  expect(await client.call("codex_get_operation_status", { operation_id, include_controls: true })).toMatchObject({
    status: "running", reconciliationState: { trustedTerminal: false }, controls: { commands: [
      { commandId, status: "completed", result: { requestAccepted: true, interrupted: false, terminalConfirmed: false } },
    ] },
  });
  expect(state().delivery.rejectedAt).toBeUndefined();
  expect(storage.list_app_server_events().filter(row => row.method === "turn/interrupt")).toHaveLength(1);
});

it("records an unambiguous terminal timeout and ignores a late result", async () => {
  const { client, worker, storage } = setup();
  expect([undefined, -10, "17", "bad", 8000].map(timeout_seconds => worker_command_timeout_seconds({ timeout_seconds })))
    .toEqual([30, 1, 17, 30, 7200]);
  const { commandId } = await client.call("codex_restart_app_server", { timeout_seconds: 1 });
  const late = Promise.withResolvers<Payload>();
  vi.spyOn(worker.service, "call").mockReturnValueOnce(late.promise);
  vi.useFakeTimers();
  try {
    const commands = worker.process_worker_commands();
    await vi.advanceTimersByTimeAsync(1100);
    await commands;
    late.resolve({ ok: true });
    await Promise.resolve();
    expect(storage.get_worker_command(commandId)).toMatchObject({ status: "timed_out", completed_at: expect.any(String) });
    expect(client.worker.codex_get_worker_command_status({ command_id: commandId })).toMatchObject({
      pollRecommended: false, nextRecommendedAction: "inspect_worker_command", result: { commandTimedOut: true, status: "timed_out" },
    });
  } finally { vi.useRealTimers(); }
});

it("does not start compaction when a resume completes after the command deadline", async () => {
  const { client, worker, storage, project, project_id } = setup();
  const app = await worker.service.app();
  app.tracker.register_turn({ turn_id: "turn", thread_id: "thread", project_path: project, project_id, status: "completed" });
  const late = Promise.withResolvers<Payload>();
  const resume = vi.spyOn(app, "thread_resume").mockReturnValueOnce(late.promise);
  const compact = vi.spyOn(app, "thread_compact_start");
  const { commandId } = await client.call("codex_start_thread_compaction", { thread_id: "thread", timeout_seconds: 1 });
  vi.useFakeTimers();
  try {
    const commands = worker.process_worker_commands();
    await vi.advanceTimersByTimeAsync(1100);
    await commands;
    expect(resume).toHaveBeenCalledOnce();
    expect(storage.get_worker_command(commandId)?.status).toBe("timed_out");
    late.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(compact).not.toHaveBeenCalled();
    expect(lifecycle_actions(storage)[0]?.status).toBe("failed");
  } finally { vi.useRealTimers(); }
});

it("does not restart inventory RPCs after a worker shutdown", async () => {
  const { client, worker, storage } = setup();
  const app = await worker.service.app();
  const late = Promise.withResolvers<Payload>();
  const first = vi.spyOn(app, "model_list").mockReturnValueOnce(late.promise);
  const next = vi.spyOn(app, "permission_profile_list");
  const { commandId } = await client.call("codex_get_runtime_capabilities", { refresh: true });
  const commands = worker.process_worker_commands();
  await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
  worker.stop();
  await commands;
  late.resolve({});
  await new Promise(resolve => setImmediate(resolve));
  expect(next).not.toHaveBeenCalled();
  expect(storage.get_worker_command(commandId)?.status).toBe("cancelled");
  expect(storage.get_latest_status_snapshot("runtime_capabilities")).toBeNull();
});

it("bounds worker startup recovery before registration and retries safely on restart", () => {
  const { storage, makeWorker, submit } = setup();
  const operation = submit("waiting for startup recovery");
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    let failure: unknown;
    try { makeWorker(); } catch (error) { failure = error; }
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(sqlite_busy_details(failure)).toMatchObject({
      category: "sqlite_busy", lockWaitMs: expect.any(Number), retryCount: expect.any(Number),
    });
    expect(storage.list_workers()).toEqual([]);
    expect(storage.get_operation(operation)).toMatchObject({ status: "queued", lease_owner: null });
  } finally {
    writer.close();
  }
  const restarted = makeWorker();
  expect(restarted.service.startup_recovery.resetOperationIds).toEqual([operation]);
  expect(storage.get_operation(operation)).toMatchObject({ status: "queued", lease_owner: null, attempt_count: 0 });
});

it("yields on a busy heartbeat and registers after unlock before scheduling work", async () => {
  const { worker, storage } = setup();
  const beat = vi.spyOn(worker, "heartbeat");
  const schedule = vi.spyOn(worker, "schedule_startable_operations");
  const writer = new DatabaseSync(storage.path);
  writer.exec("BEGIN IMMEDIATE");
  const start = performance.now();
  const task = worker.run_forever();
  try {
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(beat).toHaveBeenCalledTimes(1);
    expect(schedule).not.toHaveBeenCalled();
    expect(storage.get_worker(worker.worker_id)).toBeNull();
    writer.exec("ROLLBACK");
    await vi.waitFor(() => expect(storage.get_worker(worker.worker_id)?.status).toBe("running"), { timeout: 3_000 });
    expect(schedule).toHaveBeenCalled();
    expect(beat.mock.calls.map(([row]) => row.status)).toEqual(["running", "running"]);
  } finally {
    writer.close();
    worker.stop();
    await task;
  }
  expect(storage.get_worker(worker.worker_id)?.status).toBe("stopped");
});

it("does not write a second degraded heartbeat after a failed schedule lock", async () => {
  const { worker, storage, submit } = setup();
  const operation = submit("waiting for writer");
  const writer = new DatabaseSync(storage.path);
  const beat = vi.spyOn(worker, "heartbeat");
  const schedule = worker.schedule_startable_operations.bind(worker);
  vi.spyOn(worker, "schedule_startable_operations").mockImplementationOnce(() => {
    writer.exec("BEGIN IMMEDIATE");
    schedule();
  });
  const task = worker.run_forever();
  try {
    expect(writer.isTransaction).toBe(true);
    expect(beat).toHaveBeenCalledTimes(1);
    expect(storage.get_operation(operation)).toMatchObject({ status: "queued", lease_owner: null });
  } finally {
    writer.close();
    worker.stop();
    await task;
  }
});

it("retries a blocked periodic heartbeat promptly without stacking timers", async () => {
  const { worker, storage } = setup();
  const observer = new CentralWorker(worker.service, { observe: true, interval_seconds: 3600 });
  const beat = vi.spyOn(observer, "heartbeat");
  const writer = new DatabaseSync(storage.path);
  // Advance only the timer between pulses; the SQLite lock and wait are real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const task = observer.run_forever();
  try {
    const original = storage.get_worker(observer.worker_id)!.last_heartbeat_at;
    writer.exec("BEGIN IMMEDIATE");
    vi.advanceTimersByTime(5_000);
    expect(beat).toHaveBeenCalledTimes(2);
    expect(storage.get_worker(observer.worker_id)?.last_heartbeat_at).toBe(original);
    writer.exec("ROLLBACK");
    vi.advanceTimersByTime(1_000);
    expect(beat).toHaveBeenCalledTimes(3);
    expect(storage.get_worker(observer.worker_id)?.last_heartbeat_at).not.toBe(original);
    vi.advanceTimersByTime(4_999);
    expect(beat).toHaveBeenCalledTimes(3);
  } finally {
    writer.close();
    observer.stop();
    await task;
    vi.useRealTimers();
  }
});

it("observes passively and stops promptly even while waiting on a long scheduling interval", async () => {
  const { client, worker, storage, submit } = setup();
  const observer = new CentralWorker(worker.service, { observe: true, interval_seconds: 3600 });
  const operation = submit("passive");
  const { commandId } = await client.call("codex_restart_app_server", {});
  const task = observer.run_forever();
  expect(storage.get_worker(observer.worker_id)).toMatchObject({ role: "observe", status: "running" });
  observer.stop();
  await task;
  expect(storage.get_worker(observer.worker_id)).toMatchObject({ role: "observe", status: "stopped" });
  expect(storage.get_worker_command(commandId)?.status).toBe("queued");
  expect(storage.get_operation(operation)?.lease_owner).toBeNull();
  expect(observer.service.app_server).toBeNull();
});

it("stops command processing and scheduling if a local checkout disappears", async () => {
  const { client, worker, storage, submit } = setup();
  const operation_id = submit("bound local operation");
  const { commandId } = await client.call("codex_restart_app_server", {});
  worker.service.config.local_worktree = new LocalWorktree("missing", "missing/.git", "old-key");
  await expect(worker.run_forever()).rejects.toThrow("Local Git worktree changed");
  expect(storage.get_worker(worker.worker_id)?.status).toBe("stopped");
  expect(storage.get_worker_command(commandId)?.status).toBe("queued");
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "queued", lease_owner: null });
  expect(worker.service.app_server).toBeNull();
});
