import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { operation_request_from_row, operation_tool_args } from "../src/operation_payloads.js";
import { service_fixture } from "./service_fixture.js";

const uncommitted = { target_type: "uncommitted_changes" };

function claim({ storage, worker_owner }: ReturnType<typeof service_fixture>["service"], id: string) {
  expect(storage.acquire_operation_lease(id, {
    lease_owner: worker_owner, now: now_iso(), lease_expires_at: future_iso(60),
  })).toBeTruthy();
}

it("validates target and scope before creating review or queue rows", async () => {
  const { service, storage, project_id, root } = service_fixture({ execution_mode: "client" });
  for (const args of [uncommitted, { project_id, target_type: "custom" }, { project_id, target_type: "commit" },
    { project_id, target_type: "base_branch" }, { project_id, ...uncommitted, delivery: "other" }, { cwd: root, ...uncommitted }]) {
    expect(await service.call("codex_start_review_workflow", args)).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  }
  expect(storage.list_workflows()).toEqual([]);
  expect(storage.list_operation_scheduling()).toEqual([]);
  expect(service.app_server).toBeNull();
});

it("keeps review threads inside their recorded grant, rejecting ambient and cross-project paths", () => {
  const { service, config, project, storage } = service_fixture({ execution_mode: "client" });
  const other = join(config.projects_root, "Other");
  mkdirSync(other);
  config.bind_projects({ A: project, B: other });
  const now = now_iso();
  storage.upsert_tracked_turn({
    thread_id: "known", turn_id: "old", project_id: "A", project_path: project, status: "completed",
    started_at: now, updated_at: now, completed_at: now, final_message: "done",
  });
  const start = (args: Payload) => service.reviews.codex_start_review_workflow({ ...uncommitted, ...args });
  expect(() => start({ project_id: "A", cwd: other })).toThrow(/bound project/);
  expect(() => start({ thread_id: "known", project_id: "B" })).toThrow(/different project/);
  expect(() => start({ thread_id: "unknown" })).toThrow();
  expect(storage.list_workflows()).toEqual([]);
});

it("queues inline reviews durably, exposes worker pressure, and replays a request only once", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client", inherit_permissions: true });
  const args = { project_id, ...uncommitted, client_request_id: "r1", sandbox: "danger-full-access", approval_policy: "never" };
  const start = await service.call("codex_start_review_workflow", args);
  expect(start).toMatchObject({
    ok: true, idempotent: false, phase: "queued", workflowKind: "code_review", reviewDelivery: "inline",
    reviewTarget: { type: "uncommittedChanges" }, reviewSourceThreadId: null,
    workflowOperationQueueState: { available: true, queueStatus: "queued", queuedReason: "no_live_worker" },
    nextRecommendedAction: "inspect_worker_health",
  });
  const repeat = await service.call("codex_start_review_workflow", args);
  expect(repeat).toMatchObject({
    idempotent: true, idempotencyScope: "start", workflowId: start.workflowId, currentOperationId: start.reviewOperationId,
  });
  expect(storage.list_operation_scheduling()).toHaveLength(1);
  expect(storage.list_workflows()).toHaveLength(1);
  const row = storage.get_operation(start.reviewOperationId)!;
  expect(row).toMatchObject({
    workflow_id: start.workflowId, operation_type: "review_start", submitter_config_fingerprint: service.config_fingerprint,
  });
  expect(operation_request_from_row(row)).toMatchObject({
    _operation_id: row.operation_id, workflow_id: row.workflow_id, sandbox: "danger-full-access", approval_policy: "never",
  });
  expect(start.runtimePolicy).toMatchObject({ requestedSandbox: "danger-full-access", effectiveApprovalPolicy: "never", appliedSandbox: null });
  expect(await service.call("codex_start_review_workflow", { ...args, sandbox: "read-only" }))
    .toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  expect(storage.get_prompt_submission_by_operation(row.operation_id)).toBeNull();
  storage.update_operation_scheduling(row.operation_id, {
    queue_status: "queued", queued_reason: "resource_lock_conflict", updated_at: now_iso(),
  });
  expect(service.workflows.codex_get_workflow_status({ workflow_id: start.workflowId }).nextRecommendedAction)
    .toBe("wait_for_resource_lock");
  expect(service.app_server).toBeNull();
});

it("verifies an inline review's existing source and rejects unattested detached overrides before queueing", async () => {
  const { service, storage, config, project } = service_fixture({ execution_mode: "worker" });
  config.bind_projects({ first: project });
  const now = now_iso();
  storage.upsert_tracked_turn({
    thread_id: "known", turn_id: "prior", status: "completed", project_id: "first", project_path: project,
    started_at: now, updated_at: now, completed_at: now, final_message: "prior",
  });
  const args = { ...uncommitted, thread_id: "known", sandbox: "danger-full-access", approval_policy: "never" };
  expect(() => service.reviews.codex_start_review_workflow(args)).toThrow("delivery=inline");
  expect(storage.list_operations()).toHaveLength(0);
  const started = service.reviews.codex_start_review_workflow({ ...args, delivery: "inline" });
  const app = await service.app();
  const review = vi.spyOn(app, "review_start");
  vi.spyOn(app, "thread_resume").mockResolvedValueOnce({
    thread: { id: "known" }, sandbox: { type: "readOnly" }, approvalPolicy: "never",
  });
  await service.operations.run_operation(started.reviewOperationId);
  expect(review).not.toHaveBeenCalled();
  expect(service.operations.codex_get_operation_status({ operation_id: started.reviewOperationId })).toMatchObject({
    status: "failed", turnId: null, reconciliationState: {
      trustedTerminal: true, preTurnRejection: { code: "CODEX_PERMISSION_DENIED", field: "sandbox" },
    },
  });
  expect(service.workflows.codex_get_workflow_status({ workflow_id: started.workflowId })).toMatchObject({
    status: "failed", runtimePolicy: {
      appliedSource: "thread/resume", requestedSandbox: "danger-full-access", appliedSandbox: "read-only", appliedApprovalPolicy: "never",
    },
  });
});

it("never dispatches a review on a busy source, even when it becomes busy after enqueue", async () => {
  const { service, config, storage, project } = service_fixture({ execution_mode: "client" });
  config.bind_projects({ first: project });
  const now = now_iso();
  const thread = {
    thread_id: "known", turn_id: "active", status: "running", project_id: "first", project_path: project,
    started_at: now, updated_at: now,
  };
  storage.upsert_tracked_turn(thread);
  const args = { ...uncommitted, thread_id: "known" };
  expect(await service.call("codex_start_review_workflow", args)).toMatchObject({ error: { code: "CODEX_BUSY" } });
  storage.update_tracked_turn_status("active", { status: "completed", final_message: "okay", updated_at: now, completed_at: now });
  const { reviewOperationId } = service.reviews.codex_start_review_workflow(args);
  storage.upsert_tracked_turn({ ...thread, turn_id: "new" });
  const app = await service.app();
  const review = vi.spyOn(app, "review_start");
  const request = operation_tool_args(operation_request_from_row(storage.get_operation(reviewOperationId)!));
  await expect(service.reviews.review_start_resolved({ args: request })).rejects.toMatchObject({ code: "CODEX_BUSY" });
  expect(review).not.toHaveBeenCalled();
  expect(operation_request_from_row(storage.get_operation(reviewOperationId)!)).not.toHaveProperty("_review_start_attempted");
});

it("does not publish a stale source or start a review after losing the dispatch lease", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client" });
  const { reviewOperationId: id, workflowId } = service.reviews.codex_start_review_workflow({ project_id, ...uncommitted });
  claim(service, id);
  const app = await service.app();
  vi.spyOn(app, "thread_start").mockImplementation(async () => {
    storage.update_operation(id, { lease_owner: "successor" });
    return { thread: { id: "stale" } };
  });
  const review = vi.spyOn(app, "review_start");
  const args = operation_tool_args(operation_request_from_row(storage.get_operation(id)!));
  await expect(service.reviews.review_start_resolved({ args })).rejects.toThrow(/lease/);
  expect(review).not.toHaveBeenCalled();
  expect(operation_request_from_row(storage.get_operation(id)!)._review_source_thread_id).toBeNull();
  expect(storage.get_workflow(workflowId)?.review_source_thread_id).toBeNull();
});

it("creates a source once, records uncertainty before review/start, and never requeues an ambiguous review", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "worker" });
  const queued = service.reviews.codex_start_review_workflow({ project_id, ...uncommitted, client_request_id: "uncertain" });
  const { reviewOperationId: id, workflowId: workflow_id } = queued;
  const app = await service.app();
  const source = vi.spyOn(app, "thread_start");
  const review = vi.spyOn(app, "review_start").mockImplementation(async options => {
    options.before_write!(42, app.process_generation);
    const row = storage.get_operation(id)!;
    expect(row).toMatchObject({ status: "running", phase: "recovery_pending" });
    expect(JSON.parse(row.execution_json)).toMatchObject({ requestId: 42, reason: "review_receipt_pending" });
    expect(operation_request_from_row(row)).toMatchObject({
      _review_source_known: true, _review_source_thread_id: "thread", _review_start_attempted: true,
    });
    expect(storage.get_workflow(workflow_id)).toMatchObject({ review_source_thread_id: "thread", phase: "starting_review" });
    throw new Error("connection closed during review/start");
  });
  await service.operations.run_operation(id);
  await service.operations.run_operation(id);
  const repeated = service.reviews.codex_start_review_workflow({ client_request_id: "uncertain" });
  expect(repeated).toMatchObject({
    idempotent: true, workflowId: workflow_id, phase: "recovery_pending", status: "running",
    reviewSourceThreadId: "thread", finalReport: null, pollRecommended: true,
  });
  expect(storage.get_operation(id)).toMatchObject({
    next_attempt_at: null, status: "running", phase: "recovery_pending", last_error: expect.stringContaining("connection closed"),
  });
  expect(source).toHaveBeenCalledOnce();
  expect(review).toHaveBeenCalledExactlyOnceWith({
    thread_id: "thread", target: { type: "uncommittedChanges" }, delivery: "inline", timeout_seconds: 300,
    before_write: expect.any(Function),
  });
});

it.each(["immediate", "late"])("holds an inline review on a mismatched %s thread receipt without replay", async timing => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "worker" });
  const { reviewOperationId: id, workflowId: workflow_id } = service.reviews.codex_start_review_workflow({
    project_id, target_type: "custom", instructions: "hold review receipt", delivery: "inline",
    sandbox: "read-only", timeout_seconds: 1,
  });
  const app = await service.app();
  const review = vi.spyOn(app, "review_start");
  if (timing === "immediate") review.mockImplementation(async options => {
    options.before_write!(47, app.process_generation);
    return {
      reviewThreadId: "detached", turn: { id: "review-turn" },
      _processGeneration: app.process_generation, _requestId: 47,
    };
  });
  await service.operations.run_operation(id);
  if (timing === "late") await app.request("release/receipt", {}, 2);
  await service.operations.run_operation(id);
  expect(review).toHaveBeenCalledOnce();
  expect(storage.get_operation(id)).toMatchObject({
    chat_id: "thread", turn_id: null, status: "running", phase: "recovery_pending", attempt_count: 1,
  });
  expect(storage.get_tracked_turn("review-turn")).toBeNull();
  expect(storage.get_workflow(workflow_id)).toMatchObject({
    review_source_thread_id: "thread", review_thread_id: null, review_turn_id: null,
  });
  expect(service.workflows.codex_get_workflow_status({ workflow_id })).toMatchObject({
    phase: "recovery_pending", finalReport: null, runtimePolicy: { appliedSandbox: "read-only" },
  });
});

it("tracks and reconciles a detached review without creating another source or prompt", async () => {
  const { service, storage, config, project } = service_fixture({ execution_mode: "client" });
  config.bind_projects({ first: project });
  const now = now_iso();
  storage.upsert_tracked_turn({
    thread_id: "source", turn_id: "prior", project_id: "first", project_path: project, status: "completed",
    started_at: now, updated_at: now, completed_at: now, final_message: "prior result",
  });
  const started = service.reviews.codex_start_review_workflow({
    thread_id: "source", target_type: "base_branch", base_branch: "main", client_request_id: "detached",
  });
  expect(started).toMatchObject({ reviewSourceThreadId: "source", reviewDelivery: "detached" });
  const app = await service.app();
  const source = vi.spyOn(app, "thread_start");
  const writer = new DatabaseSync(storage.path);
  const review = vi.spyOn(app, "review_start").mockImplementation(async options => {
    options.before_write!(45, app.process_generation);
    writer.exec("BEGIN IMMEDIATE");
    return { reviewThreadId: "separate", reviewTurn: { id: "acknowledged" }, _requestId: 45, _processGeneration: app.process_generation };
  });
  const row = storage.get_operation(started.reviewOperationId)!;
  claim(service, row.operation_id);
  storage.update_operation_scheduling(row.operation_id, {
    queue_status: "scheduled", queued_reason: null, worker_id: "fixture", scheduled_at: now, updated_at: now,
  });
  const pending = service.reviews.review_start_resolved({ args: operation_tool_args(operation_request_from_row(row)) });
  try {
    await vi.waitFor(() => expect(writer.isTransaction).toBe(true));
    expect(storage.get_operation(row.operation_id)?.phase).toBe("recovery_pending");
  } finally { writer.close(); }
  const result = await pending;
  expect(result).toMatchObject({
    accepted: true, reviewState: { accepted: true, sourceThreadId: "source", reviewThreadId: "separate", reviewTurnId: "acknowledged" },
  });
  expect(review).toHaveBeenCalledExactlyOnceWith({
    thread_id: "source", target: { type: "baseBranch", branch: "main" }, delivery: "detached", timeout_seconds: 300,
    before_write: expect.any(Function),
  });
  expect(source).not.toHaveBeenCalled();
  expect(storage.get_tracked_turn("acknowledged")).toMatchObject({ thread_id: "separate", project_id: "first", status: "running" });
  const params = { workflow_id: started.workflowId };
  expect(service.workflows.codex_get_workflow_status(params)).toMatchObject({
    reviewSourceThreadId: "source", reviewThreadId: "separate", phase: "reviewing", nextRecommendedAction: "wait_review",
  });
  const finishedAt = now_iso();
  storage.update_tracked_turn_status("acknowledged", {
    status: "completed", final_message: "No findings.", updated_at: finishedAt, completed_at: finishedAt,
  });
  const before = storage.get_workflow(started.workflowId);
  const completed = service.workflows.codex_get_workflow_status(params);
  expect(completed).toMatchObject({
    phase: "completed", reviewOperation: { status: "completed" }, nextRecommendedAction: "read_review_report",
    finalReport: { text: "No findings.", turnId: "acknowledged", threadId: "separate" }, pollRecommended: false,
  });
  expect(storage.get_workflow(started.workflowId)).toEqual(before);
  const refreshed = service.workflows.codex_get_workflow_status({ ...params, refresh_live: true });
  expect(refreshed.latestReportHash).toEqual(completed.latestReportHash);
  expect(storage.get_workflow(started.workflowId)?.latest_report_hash).toBeTruthy();
  expect(storage.get_prompt_submission_by_operation(row.operation_id)).toBeNull();
});

it("recovers only the acknowledged, terminal review from history, never prior or later assistant text", async () => {
  const { service, storage, project, config } = service_fixture();
  const path = join(config.sessions_dir, "rollout-review.jsonl");
  const write = (done: boolean) => {
    const frames: [string, Payload][] = [
      ["session_meta", { id: "target", cwd: project }],
      ["turn_context", { turn_id: "old" }],
      ["event_msg", { type: "agent_message", message: "stale report" }],
      ["event_msg", { type: "task_complete", turn_id: "old" }],
      ["turn_context", { turn_id: "ack" }],
      ["event_msg", { type: "agent_message", message: "The reviewed report" }],
    ];
    if (done) frames.push(["event_msg", { type: "task_complete", turn_id: "ack" }]);
    frames.push(["turn_context", { turn_id: "tail" }], ["event_msg", { type: "agent_message", message: "unrelated result" }],
      ["event_msg", { type: "task_complete", turn_id: "tail" }]);
    writeFileSync(path, frames.map(([type, payload], index) => JSON.stringify({
      type, payload, timestamp: now_iso(Date.UTC(2026, 1, 2) + index * 1000),
    })).join("\n") + "\n");
  };
  const recover = () => service.reviews.recover_review_turn_from_history("target", "ack");
  write(false);
  expect(recover()).toBe(false);
  expect(storage.get_tracked_turn("ack")).toBeNull();
  write(true);
  const app = await service.app();
  expect(recover()).toBe(false);
  await app.stop();
  expect(recover()).toBe(true);
  expect(storage.get_tracked_turn("ack")).toMatchObject({ status: "completed", final_message: "The reviewed report" });
  expect(storage.get_tracked_turn("old")).toBeNull();
  expect(storage.get_tracked_turn("tail")).toBeNull();
});

it.each(["cancel", "rebind"])("does not send review/start after %s while creating the source", async action => {
  const { service, config, project, storage } = service_fixture({ execution_mode: "client" });
  config.bind_projects({ first: project });
  const queued = service.reviews.codex_start_review_workflow({
    ...uncommitted, project_id: "first", client_request_id: "interrupted-start",
  });
  const id = queued.reviewOperationId;
  claim(service, id);
  const args = operation_tool_args(operation_request_from_row(storage.get_operation(id)!));
  const app = await service.app();
  const controller = new AbortController();
  service.operation_tasks.set(id, { controller, promise: Promise.resolve() });
  const create = vi.spyOn(app, "thread_start").mockImplementation(async () => {
    if (action === "cancel") controller.abort();
    else {
      const other = join(config.projects_root, "Other");
      mkdirSync(other);
      config.bind_projects({ first: other });
    }
    return { thread: { id: "acknowledged-source" } };
  });
  const review = vi.spyOn(app, "review_start");
  await expect(service.reviews.review_start_resolved({ args })).rejects.toThrow();
  expect(review).not.toHaveBeenCalled();
  const persisted = operation_request_from_row(storage.get_operation(id)!);
  expect(persisted._review_source_thread_id).toBe("acknowledged-source");
  expect(persisted).not.toHaveProperty("_review_start_attempted");
  if (action === "rebind") {
    expect(() => service.workflows.codex_get_workflow_status({ workflow_id: queued.workflowId })).toThrow(/binding/);
    expect(() => service.reviews.codex_start_review_workflow({ client_request_id: "interrupted-start" })).toThrow(/binding/);
  } else {
    service.operation_tasks.delete(id);
    // No tracked turn exists yet. The paired source acknowledgements are
    // enough to resume this exact operation, not to authorize a different one.
    expect(() => service.reviews.require_source_binding("unrelated", "acknowledged-source", "first", project)).toThrow();
    const resumed = await service.reviews.review_start_resolved({ args: operation_tool_args(persisted) });
    expect(resumed).toMatchObject({ sourceThreadId: "acknowledged-source", turnId: "review" });
    expect(create).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledOnce();
  }
});

it.each(["interrupted", "aborted", "failed"])("does not let late text overwrite a %s review operation", failure => {
  const { service, project_id, storage } = service_fixture({ execution_mode: "client" });
  const { workflowId: workflow_id, reviewOperationId: id } = service.reviews.codex_start_review_workflow({
    ...uncommitted, project_id,
  });
  const now = now_iso();
  storage.update_workflow(workflow_id, { thread_id: "thread", review_turn_id: "late", review_thread_id: "thread" });
  storage.update_operation(id, {
    thread_id: "thread", turn_id: "late", status: failure, phase: failure, last_error: "runtime stopped", completed_at: now,
  });
  storage.upsert_tracked_turn({
    turn_id: "late", thread_id: "thread", status: "completed", final_message: "late report",
    started_at: now, updated_at: now, completed_at: now,
  });
  const read = () => service.workflows.codex_get_workflow_status({ workflow_id });
  const before = read();
  expect(before).toMatchObject({
    status: failure, phase: "failed", lastError: "runtime stopped", completedAt: now,
    latestReportHash: null, finalReport: null, pollRecommended: false,
  });
  expect(read().completedAt).toBe(before.completedAt);
});

it("treats an explicit review refusal as failed without replay", async () => {
  const { service, project_id, storage } = service_fixture();
  const app = await service.app();
  const review = vi.spyOn(app, "review_start");
  const started = await service.call("codex_start_review_workflow", {
    project_id, target_type: "custom", instructions: "reject review",
  });
  expect(started).toMatchObject({ phase: "queued", reviewDelivery: "inline" });
  await service.operation_tasks.get(started.reviewOperationId)?.promise;
  const poll = () => service.call("codex_get_workflow_status", { workflow_id: started.workflowId });
  for (let index = 0; index < 2; index++) {
    expect(await poll()).toMatchObject({
      phase: "failed", status: "failed", lastError: expect.stringContaining("invalid review target"),
      pollRecommended: false, nextRecommendedAction: "inspect_diagnostics",
    });
  }
  expect(review).toHaveBeenCalledOnce();
  expect(storage.get_operation(started.reviewOperationId)).toMatchObject({ status: "failed", attempt_count: 1 });
});
