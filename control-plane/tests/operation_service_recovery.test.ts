import { expect, it, vi } from "vitest";
import { future_iso, now_iso } from "../src/common.js";
import { ToolService } from "../src/tools.js";
import { TurnTracker } from "../src/turn_tracker.js";
import { CentralWorker } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";

function queuedSteer(message = "apply this correction") {
  const fixture = service_fixture({ execution_mode: "worker" });
  const { project, project_id, storage, service } = fixture;
  const tracker = new TurnTracker(storage, { hook_history_enabled: false });
  const thread_id = "thread", turn_id = "target";
  tracker.register_turn({ thread_id, turn_id, project_id, project_path: project });
  const args = { operation_type: "steer_turn", thread_id, expected_turn_id: turn_id,
    message, client_request_id: "steer-1" };
  const { operationId: id } = service.operations.codex_submit_task(args);
  const status = () => service.operations.codex_get_operation_status({ operation_id: id });
  const complete = () => tracker.record_event({ method: "turn/completed", params: {
    threadId: thread_id, turn: { id: turn_id, items: [{ type: "agentMessage", text: "target result" }] },
  } });
  return { ...fixture, id, args, status, complete };
}

it("a restarted worker dispatches a queued steer once and reuses its durable receipt", async () => {
  const { id, args, status, storage, config } = queuedSteer();
  const restarted = new ToolService(config);
  try {
    expect(restarted.startup_recovery).toMatchObject({ resetOperationIds: [id], runningOperationIds: [] });
    expect(status()).toMatchObject({ status: "queued", turnId: "target", steerState: { accepted: false } });
    const client = await restarted.app();
    const dispatch = vi.spyOn(client, "turn_steer").mockResolvedValue({ turnId: "target" });
    await restarted.operations.run_operation(id);
    expect(status()).toMatchObject({ status: "running", attemptCount: 1, steerState: { accepted: true } });
    // A receipt (including the first persisted one, before final bookkeeping)
    // supersedes a stale startable phase. Neither path may resend it.
    storage.update_operation(id, { status: "starting_turn" });
    await restarted.operations.run_operation(id);
    expect(storage.get_operation(id)).toMatchObject({ status: "running", attempt_count: 1 });
    storage.update_operation(id, { status: "queued" });
    expect(storage.recover_startup_operations({ now: now_iso() }).runningOperationIds).toEqual([id]);
    expect(restarted.operations.codex_submit_task(args)).toMatchObject({ operationId: id, idempotent: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally { await restarted.close(); }
});

it("stale recovery distinguishes queued steer targets from turn receipts", () => {
  const { id, storage } = queuedSteer();
  const recover = () => storage.recover_stale_operations({
    operation_id: id, dry_run: false, now: now_iso(), stale_before: future_iso(5),
  });
  expect(recover()).toMatchObject({ resetOperationIds: [id], runningOperationIds: [] });
  storage.update_operation(id, { result_json: '{"steerState":{"accepted":true}}' });
  expect(recover()).toMatchObject({ runningOperationIds: [id], resetOperationIds: [] });
});

it.each(["startup failure", "early shutdown"])("a steer survives %s before turn/steer without adopting target evidence", async mode => {
  const { service, storage, id, complete, status } = queuedSteer();
  vi.spyOn(service, "app").mockImplementation(async () => {
    if (mode === "early shutdown") service.operation_tasks.get(id)!.controller.abort();
    throw new Error("app not ready");
  });
  await service.operations.run_operation(id);
  expect(storage.get_operation(id)).toMatchObject({ status: "queued", attempt_count: 1, lease_owner: null });
  complete();
  const pending = status();
  expect(pending).toMatchObject({ status: "queued", steerState: { accepted: false }, reconciliationState: { trustedTerminal: false } });
  expect(pending.sessionResult).toBeUndefined();
  expect(pending.finalReport).toBeUndefined();
  expect(storage.get_operation(id)?.status).toBe("queued");
});

it("does not attribute the target's completion to a rejected steer", async () => {
  const { service, id, complete, status } = queuedSteer();
  complete();
  const dispatch = vi.spyOn(await service.app(), "turn_steer");
  await service.operations.run_operation(id);
  const result = status();
  expect(result).toMatchObject({ status: "failed", steerState: { accepted: false }, lastError: expect.stringMatching(/not active/) });
  expect(result.sessionResult).toBeUndefined();
  expect(result.finalReport).toBeUndefined();
  expect(dispatch).not.toHaveBeenCalled();
});

it("records a definitive steer refusal instead of reporting an ambiguous delivery", async () => {
  const { service, id, storage, complete, status } = queuedSteer("refuse steering");
  const dispatch = vi.spyOn(await service.app(), "turn_steer");
  await service.operations.run_operation(id);
  complete();
  storage.recover_startup_operations({ now: now_iso() });
  await service.operations.run_operation(id);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(status()).toMatchObject({
    status: "failed", steerState: { accepted: false, rejectedAt: expect.any(String), acknowledgedAt: null }, pollRecommended: false,
    lastError: "Target turn is no longer steerable.",
  });
  expect(status().finalReport).toBeUndefined();
});

it.each(["null steer error", "untyped steer error", "conflicting steer reply"])(
  "leaves %s unconfirmed after recovery without dispatching twice", async message => {
    const { service, id, storage, complete, status } = queuedSteer(message);
    const dispatch = vi.spyOn(await service.app(), "turn_steer");
    await service.operations.run_operation(id);
    complete();
    storage.recover_startup_operations({ now: now_iso() });
    await service.operations.run_operation(id);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(status()).toMatchObject({
      status: "unknown_after_app_server_exit", pollRecommended: false,
      steerState: { accepted: false, sentAt: expect.any(String), acknowledgedAt: null, rejectedAt: null },
      reconciliationState: { trustedTerminal: false },
    });
  },
);

it("does not resend a steer after losing its in-flight RPC response", async () => {
  const { service, id, storage, complete, status } = queuedSteer();
  const dispatch = vi.spyOn(await service.app(), "turn_steer").mockRejectedValue(new Error("stdout closed"));
  await service.operations.run_operation(id);
  complete();
  expect(status()).toMatchObject({
    status: "unknown_after_app_server_exit", steerState: { accepted: false, dispatchingAt: expect.any(String),
      sentAt: null, acknowledgedAt: null, rejectedAt: null }, pollRecommended: false,
  });
  storage.recover_startup_operations({ now: now_iso() });
  await service.operations.run_operation(id);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(status().finalReport).toBeUndefined();
});

it.each([
  {}, { turnId: "wrong" }, { turnId: "target", threadId: "other" },
  { turnId: "target", turn: { id: "wrong" } }, { turnId: "target", thread: { id: "other" } },
])("never treats missing or conflicting target IDs as a steer receipt: %j", async response => {
  const { service, id, status, storage, complete } = queuedSteer();
  const dispatch = vi.spyOn(await service.app(), "turn_steer").mockResolvedValue(response);
  await service.operations.run_operation(id);
  complete();
  storage.recover_startup_operations({ now: now_iso() });
  await service.operations.run_operation(id);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(status()).toMatchObject({
    turnId: "target", status: "unknown_after_app_server_exit", steerState: { accepted: false, acknowledgedAt: null },
  });
});

it("repairs a legacy falsely-running steer while leaving an active worker's lease alone", () => {
  const { id, storage } = queuedSteer();
  storage.update_operation(id, { status: "running", phase: "running", lease_owner: "other", lease_expires_at: future_iso(60) });
  storage.recover_startup_operations({ now: now_iso() });
  expect(storage.get_operation(id)).toMatchObject({ status: "running", lease_owner: "other" });
  storage.update_operation(id, { lease_expires_at: future_iso(-5) });
  storage.recover_startup_operations({ now: now_iso() });
  expect(storage.get_operation(id)).toMatchObject({ status: "queued", lease_owner: null });
  storage.update_operation(id, { status: "starting_turn", attempt_count: 1, app_server_generation: 1 });
  storage.recover_startup_operations({ now: now_iso() });
  expect(storage.get_operation(id)).toMatchObject({ status: "unknown_after_app_server_exit", completed_at: expect.any(String) });
});

it("does not report a legacy unacknowledged steer as completed by its target or replay it", async () => {
  const { id, storage, status, complete, service } = queuedSteer();
  complete();
  storage.update_operation(id, {
    status: "completed", phase: "completed", completed_at: now_iso(),
    latest_report_hash: "target-hash", final_report_json: '{"text":"target result"}',
  });
  const assertUnconfirmed = () => {
    const result = status();
    expect(result).toMatchObject({
      status: "unknown_after_app_server_exit", phase: "unknown_after_app_server_exit", latestReportHash: null,
      steerState: { accepted: false }, reconciliationState: { trustedTerminal: false }, pollRecommended: false,
    });
    expect(result.finalReport).toBeUndefined();
    expect(result.sessionResult).toBeUndefined();
  };
  assertUnconfirmed();
  storage.recover_startup_operations({ now: now_iso() });
  expect(storage.get_operation(id)).toMatchObject({
    status: "unknown_after_app_server_exit", latest_report_hash: null, final_report_json: null,
  });
  await service.operations.run_operation(id);
  expect(service.app_server).toBeNull();
  assertUnconfirmed();
});

function exhaustedOperation() {
  const fixture = service_fixture({ execution_mode: "worker" });
  const { service, storage, project_id } = fixture;
  const { operationId: id } = service.operations.codex_submit_task({
    operation_type: "start_chat", project_id, message: "exhaustion recovery", client_request_id: "last-attempt",
  });
  storage.update_operation(id, {
    status: "starting_turn", phase: "starting_turn", attempt_count: 3, max_attempts: 3,
    lease_owner: "crashed", lease_expires_at: future_iso(-60), next_attempt_at: future_iso(120),
  });
  storage.update_operation_scheduling(id, {
    queue_status: "scheduled", queued_reason: null, updated_at: now_iso(), slot_claim: { claimed: true },
  });
  storage.replace_resource_locks_for_operation({
    operation_id: id,
    locks: [{ lock_key: "project:" + project_id + ":write", worker_id: "crashed", created_at: now_iso(), expires_at: future_iso(3600) }],
  });
  const expectFailed = () => {
    expect(storage.get_operation(id)).toMatchObject({
      status: "failed", phase: "failed", completed_at: expect.any(String), last_error: expect.stringMatching(/attempt/i),
      lease_owner: null, next_attempt_at: null, attempt_count: 3,
    });
    expect(storage.get_prompt_submission_by_operation(id)).toMatchObject({ status: "failed" });
    expect(storage.get_operation_scheduling(id)).toMatchObject({ queue_status: "failed", queued_reason: null });
    expect(JSON.parse(storage.get_operation_scheduling(id)?.slot_claim_json ?? "{}").claimed).not.toBe(true);
    expect(storage.list_resource_locks({ operation_id: id })).toEqual([]);
    expect(service.operation_tasks.size).toBe(0);
    expect(service.app_server).toBeNull();
  };
  return { ...fixture, id, expectFailed };
}

it.each(["startup", "stale", "scheduler", "worker", "direct"])("settles exhausted attempts and releases locks during %s recovery", async mode => {
  const { id, service, storage, expectFailed } = exhaustedOperation();
  if (mode === "startup") {
    expect(storage.recover_startup_operations({ now: now_iso() }).resetOperationIds).toEqual([]);
  } else if (mode === "stale") {
    const options = { stale_before: future_iso(2), now: now_iso(), operation_id: id };
    expect(storage.recover_stale_operations(options).matchedOperationIds).toEqual([id]);
    expect(storage.get_operation(id)?.status).toBe("starting_turn");
    expect(storage.recover_stale_operations({ ...options, dry_run: false }).resetOperationIds).toEqual([]);
  } else if (mode === "scheduler") {
    service.operations.schedule_recoverable_operations();
  } else if (mode === "worker") {
    new CentralWorker(service).schedule_startable_operations();
  } else {
    await service.operations.run_operation(id);
  }
  expectFailed();
});

it("rolls back the claim release if settling its prompt fails", () => {
  const { storage, id } = exhaustedOperation();
  storage.connection.exec(`CREATE TRIGGER reject_prompt BEFORE UPDATE ON codex_prompt_submissions
      BEGIN SELECT RAISE(ABORT, 'reject prompt'); END;`);
  expect(() => storage.recover_startup_operations({ now: now_iso() })).toThrow("reject prompt");
  expect(storage.get_operation(id)).toMatchObject({ status: "starting_turn", lease_owner: "crashed" });
  expect(storage.get_operation_scheduling(id)?.queue_status).toBe("scheduled");
  expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(1);
});

it.each([
  ["start_chat", { turn_id: "accepted" }, "running"],
  ["fork_thread", { thread_id: "fork", request_json: "{}" }, "completed"],
  ["fork_thread", { request_json: '{"_fork_start_attempted":true}' }, "unknown_after_app_server_exit"],
  ["review_start", { request_json: '{"_review_start_attempted":true}' }, "running"],
] as const)("preserves the final %s receipt or ambiguity over the retry limit", (kind, fields, status) => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "worker" });
  const id = "last-attempt";
  storage.create_operation({
    operation_id: id, operation_type: kind, status: "starting_turn", phase: "starting_turn",
    created_at: now_iso(), updated_at: now_iso(), attempt_count: 3, max_attempts: 3, request_json: "{}", ...fields,
  });
  storage.ensure_thread_active_lock_for_operation(id, {
    worker_id: "crashed", project_id, thread_id: "thread", created_at: now_iso(), expires_at: future_iso(1800),
  });
  service.operations.schedule_recoverable_operations();
  expect(storage.get_operation(id)).toMatchObject({ status, lease_owner: null, next_attempt_at: null });
  expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(status === "running" ? 1 : 0);
  expect(service.app_server).toBeNull();
});

it("protects active leases and foreign configurations during exhausted-worker sweeps and direct dispatch", async () => {
  const { id, service, storage, expectFailed } = exhaustedOperation();
  storage.update_operation(id, { lease_expires_at: future_iso(60) });
  service.operations.schedule_recoverable_operations();
  await service.operations.run_operation(id);
  expect(storage.get_operation(id)?.lease_owner).toBe("crashed");
  storage.update_operation(id, { lease_expires_at: future_iso(-10), submitter_config_fingerprint: "other" });
  service.operations.schedule_recoverable_operations();
  await service.operations.run_operation(id);
  expect(storage.get_operation(id)?.status).toBe("starting_turn");
  expect(storage.list_resource_locks({ operation_id: id })).toHaveLength(1);
  storage.update_operation(id, { submitter_config_fingerprint: service.config_fingerprint });
  service.operations.schedule_recoverable_operations();
  expectFailed();
});

it("never retries shutdown after the final unacknowledged attempt", async () => {
  const { id, service, storage, expectFailed } = exhaustedOperation();
  storage.update_operation(id, { status: "queued", attempt_count: 2, next_attempt_at: null });
  vi.spyOn(service, "app").mockImplementation(async () => {
    service.operation_tasks.get(id)!.controller.abort();
    throw new Error("stopping");
  });
  await service.operations.run_operation(id);
  expectFailed();
});

it("distinguishes exhausted unattempted steering from accepted and ambiguous final attempts", () => {
  const { service, id, storage } = queuedSteer();
  storage.update_operation(id, { attempt_count: 3, max_attempts: 3 });
  service.operations.schedule_recoverable_operations();
  expect(storage.get_operation(id)).toMatchObject({ status: "failed", last_error: expect.stringMatching(/attempt/i) });
  storage.update_operation(id, { status: "starting_turn", app_server_generation: 1 });
  service.operations.schedule_recoverable_operations();
  expect(storage.get_operation(id)?.status).toBe("unknown_after_app_server_exit");
  storage.update_operation(id, { status: "starting_turn", result_json: '{"steerState":{"accepted":true}}' });
  service.operations.schedule_recoverable_operations();
  expect(storage.get_operation(id)?.status).toBe("running");
  expect(service.app_server).toBeNull();
});
