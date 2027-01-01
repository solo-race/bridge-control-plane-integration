import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { now_iso, type Payload } from "../src/common.js";
import { state_busy } from "../src/errors.js";
import { operation_request_from_row } from "../src/operation_payloads.js";
import { PendingInteractionManager, TOOL_USER_INPUT_METHOD } from "../src/pending_interactions.js";
import { plan_hash_for_text } from "../src/plan_quality.js";
import { service_fixture } from "./service_fixture.js";

const plan = "<proposed_plan>Implement and verify the change.</proposed_plan>";
const now = "2026-06-02T12:00:00+00:00";

function fixture(fields: Payload = {}) {
  const fixture = service_fixture({ execution_mode: "client" });
  const { service, project_id, storage, project } = fixture;
  const workflow_id = "workflow";
  const thread_id = "thread";
  storage.create_workflow({
    workflow_id, project_id, thread_id, plan_turn_id: "official", phase: "planning", status: "planning",
    client_request_id: "prepare", created_at: now, updated_at: now, ...fields,
  });
  function turn(turn_id: string, extra: Payload = {}) {
    storage.upsert_tracked_turn({
      turn_id, thread_id, chat_id: thread_id, project_id, project_path: project, status: "completed",
      started_at: now, completed_at: now, updated_at: now, ...extra,
    });
  }
  function artifact(turn_id: string, text = plan, extra: Payload = {}) {
    storage.upsert_tracked_plan_item({
      turn_id, thread_id, item_id: turn_id + "-plan", status: "completed", text,
      created_at: now, completed_at: now, updated_at: now, sequence: 1, payload_json: "{}", ...extra,
    });
  }
  const status = (args: Payload = {}) => service.workflows.codex_get_workflow_status({ workflow_id, ...args });
  const adopt = (candidate_turn_id: string, text = plan) => service.workflows.codex_adopt_workflow_plan({
    workflow_id, candidate_turn_id, candidate_plan_hash: plan_hash_for_text(text),
  });
  return { ...fixture, thread_id, workflow_id, turn, artifact, status, adopt };
}

it("does not treat contention reading the plan turn as absent evidence", () => {
  const { status, service } = fixture();
  vi.spyOn(service.operations, "codex_get_turn_status").mockImplementationOnce(() => { throw state_busy("retry status"); });
  expect(status).toThrow("retry status");
});

it("queues idempotent plan starts with the selected runtime policy and does not start a client runtime", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client" });
  const args = { message: "make a plan", project_id, client_request_id: "plan-1", goal: "deliver", sandbox: "read-only" };
  const first = await service.workflows.codex_start_plan_workflow(args);
  expect(first).toMatchObject({
    ok: true, idempotent: false, phase: "planning", threadId: null, planTurnId: null, workflowKind: "plan_then_execute",
    effectiveSandbox: "read-only", requestedSandbox: "read-only", runtimePolicyAdjusted: false,
    threadGoal: { configured: true, desiredObjective: "deliver", syncState: "pending_thread" },
    workflowOperationQueueState: { available: true, queueStatus: "queued", queuedReason: "no_live_worker" },
    nextRecommendedAction: "inspect_worker_health",
  });
  expect(first.planOperationId).toEqual(first.currentOperationId);
  const request = operation_request_from_row(storage.get_operation(first.planOperationId)!);
  expect(request).toMatchObject({ collaboration_mode: "plan", sandbox: "read-only" });
  expect(request).not.toHaveProperty("goal");
  expect(await service.workflows.codex_start_plan_workflow(args)).toMatchObject({
    workflowId: first.workflowId, idempotent: true, idempotencyScope: "start", planOperationId: first.planOperationId,
  });
  await expect(service.workflows.codex_start_plan_workflow({ ...args, sandbox: "danger-full-access" }))
    .rejects.toThrow("different permission request");
  expect(storage.list_workflows()).toHaveLength(1);
  expect(storage.list_operation_scheduling()).toHaveLength(1);
  expect(service.app_server).toBeNull();
});

it("reports the same scheduling action in the queue, operation and workflow", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client" });
  const { workflowId, planOperationId } = await service.workflows.codex_start_plan_workflow({ project_id, message: "plan" });
  storage.upsert_worker({
    worker_id: "fixture", role: "worker", status: "running", hostname: "host", pid: 101,
    config_fingerprint: service.config_fingerprint, runners: { codex_app_server: true, pi_rpc: null },
    started_at: now_iso(), last_heartbeat_at: now_iso(),
  });
  for (const [queued_reason, nextRecommendedAction] of [
    ["waiting_for_worker", "wait_for_worker_slot"],
    ["write_project_slot_limit", "wait_for_worker_slot"],
    ["app_server_backpressure", "inspect_worker_health"],
    ["config_fingerprint_mismatch", "inspect_worker_health"],
    ["resource_lock_conflict", "wait_for_resource_lock"],
  ]) {
    storage.update_operation_scheduling(planOperationId, { queue_status: "queued", queued_reason, updated_at: now_iso() });
    expect(await service.call("codex_get_queue_status", {})).toMatchObject({
      nextRecommendedAction, queueSummary: { blockedByLocks: queued_reason === "resource_lock_conflict" ? 1 : 0 },
    });
    expect(await service.call("codex_get_operation_status", { operation_id: planOperationId })).toMatchObject({ nextRecommendedAction });
    expect(await service.call("codex_get_workflow_status", { workflow_id: workflowId })).toMatchObject({ nextRecommendedAction });
  }
});

it("does not keep recommending capacity waits after losing the compatible worker", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client" });
  const { workflowId, planOperationId } = await service.workflows.codex_start_plan_workflow({ project_id, message: "plan" });
  const worker = {
    worker_id: "fixture", role: "worker", status: "running", hostname: "host", pid: 101,
    config_fingerprint: service.config_fingerprint, runners: { codex_app_server: true, pi_rpc: null },
    started_at: now_iso(Date.now() - 180_000), last_heartbeat_at: now_iso(),
  };
  const pressure = (queued_reason: string) => storage.update_operation_scheduling(planOperationId, {
    queue_status: "queued", queued_reason, updated_at: now_iso(),
  });
  const check = (queuedReason: string, nextRecommendedAction: string) => {
    expect(service.worker.codex_get_queue_status({})).toMatchObject({
      nextRecommendedAction, queuedOperations: [{ queuedReason }], queueReasons: { [queuedReason]: 1 },
    });
    expect(service.operations.codex_get_operation_status({ operation_id: planOperationId })).toMatchObject({
      nextRecommendedAction, queueState: { queuedReason }, slotState: { claimed: false }, status: "queued",
    });
    expect(service.workflows.codex_get_workflow_status({ workflow_id: workflowId })).toMatchObject({
      nextRecommendedAction, workflowOperationQueueState: { queuedReason },
    });
  };
  storage.upsert_worker(worker);
  pressure("global_slot_limit");
  check("global_slot_limit", "wait_for_worker_slot");
  storage.upsert_worker({ ...worker, status: "stopped" });
  check("no_live_worker", "inspect_worker_health");
  storage.upsert_worker({ ...worker, last_heartbeat_at: now_iso(Date.now() - 130_000) });
  check("stale_heartbeat", "inspect_worker_health");
  storage.upsert_worker({ ...worker, config_fingerprint: "different" });
  check("config_fingerprint_mismatch", "inspect_worker_health");
  expect(storage.get_operation_scheduling(planOperationId)?.queued_reason).toBe("global_slot_limit");
  storage.upsert_worker(worker);
  check("global_slot_limit", "wait_for_worker_slot");
  storage.upsert_worker({ ...worker, status: "stopped" });
  pressure("app_server_backpressure");
  check("no_live_worker", "inspect_worker_health");
  pressure("resource_lock_conflict");
  check("resource_lock_conflict", "wait_for_resource_lock");
  expect(storage.get_operation(planOperationId)).toMatchObject({ lease_owner: null, attempt_count: 0 });
});

it("retains permitted explicit overrides in an inherited-permission plan", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client", inherit_permissions: true });
  const result = await service.workflows.codex_start_plan_workflow({
    project_id, message: "plan", approval_policy: "never", sandbox: "danger-full-access",
  });
  const request = operation_request_from_row(storage.get_operation(result.planOperationId)!);
  expect(request).toMatchObject({ approval_policy: "never", sandbox: "danger-full-access" });
  expect(result.runtimePolicy).toMatchObject({
    requestedSandbox: "danger-full-access", effectiveSandbox: "danger-full-access", appliedSandbox: null,
    requestedApprovalPolicy: "never", effectiveApprovalPolicy: "never", appliedApprovalPolicy: null,
  });
  expect(result.runtimePolicyAdjusted).toBe(false);
});

it("rejects invalid starts before queueing or recording a prompt", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client" });
  for (const args of [
    { goal_completion_action: "other" }, { goal_token_budget: -1 }, { goal_token_budget: "bad" },
    { goal: "x".repeat(20001) }, { message: "" }, { first_message_max_chars: 1 },
  ]) {
    expect(await service.call("codex_start_plan_workflow", { project_id, message: "plan", ...args }))
      .toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  }
  expect(storage.list_workflows()).toEqual([]);
  expect(storage.list_operation_scheduling()).toEqual([]);
});

it("rolls back a failed workflow insert with its operation, queue and prompt", async () => {
  const { service, storage, project_id } = service_fixture({ execution_mode: "client" });
  const insert = vi.spyOn(storage, "create_workflow").mockImplementationOnce(() => { throw new Error("write failed"); });
  const args = { project_id, client_request_id: "retry", message: "same plan" };
  await expect(service.workflows.codex_start_plan_workflow(args)).rejects.toThrow("write failed");
  expect(storage.list_operation_scheduling()).toHaveLength(0);
  expect(storage.all("SELECT * FROM codex_operations")).toHaveLength(0);
  insert.mockRestore();
  expect(await service.workflows.codex_start_plan_workflow(args)).toMatchObject({ idempotent: false, phase: "planning" });
});

it("imports a later transcript candidate, adopts its exact hash once and preserves the selected turn", () => {
  const { thread_id, config, project, turn, artifact, status, adopt, workflow_id, storage } = fixture({ phase: "failed", status: "failed" });
  turn("official", { final_message: "Permission denied" });
  artifact("official", "Permission denied");
  const frames: [string, Payload][] = [
    ["session_meta", { id: thread_id, cwd: project }], ["turn_context", { turn_id: "candidate" }],
    ["response_item", { type: "message", role: "assistant", content: plan }],
    ["event_msg", { type: "task_complete", turn_id: "candidate" }],
  ];
  writeFileSync(join(config.sessions_dir, "rollout-thread.jsonl"), frames.map(([type, payload], i) => JSON.stringify({
    type, payload, timestamp: now_iso(Date.parse(now) + (i + 1) * 1000),
  })).join("\n") + "\n");
  const passive = status();
  expect(passive.workflowObservation.importStatus.reason).toBe("passive_polling");
  expect(storage.get_tracked_turn("candidate")).toBeNull();
  const refreshed = status({ refresh_live: true });
  expect(refreshed).toMatchObject({
    phase: "plan_candidate_found", nextRecommendedAction: "adopt_candidate_plan",
    workflowObservation: {
      officialPlanQuality: "blocker", threadAdvancedAfterOfficialTurn: true, recoverableCandidateFound: true,
      candidatePlans: [{ turnId: "candidate", planHash: plan_hash_for_text(plan), source: "transcript_import", quality: "valid_plan" }],
    },
  });
  expect(() => adopt("candidate", "stale")).toThrow(/not found/);
  expect(adopt("candidate")).toMatchObject({
    phase: "plan_ready", planTurnId: "candidate", idempotent: false, latestPlanHash: plan_hash_for_text(plan),
    adoptedPlan: { turnId: "candidate", quality: "valid_plan" },
  });
  expect(adopt("candidate")).toMatchObject({ idempotent: true, idempotencyScope: "adopt_plan" });
  expect(storage.list_workflow_events(workflow_id).filter(e => e.event_type === "workflow_plan_adopted")).toHaveLength(1);
});

it("rejects cross-thread, incomplete, blocker, stale and post-approval plan adoption", () => {
  const { storage, workflow_id, adopt, artifact } = fixture();
  artifact("different", plan, { thread_id: "other" });
  artifact("partial", plan, { status: "in_progress" });
  artifact("blocker", "Cannot access the repository");
  artifact("plain", "Just a preview", { payload_json: JSON.stringify({ source: "transcript_import" }) });
  artifact("match");
  expect(() => adopt("different")).toThrow(/different thread/);
  expect(() => adopt("partial")).toThrow(/not a valid/);
  expect(() => adopt("blocker", "Cannot access the repository")).toThrow(/not a valid/);
  expect(() => adopt("plain", "Just a preview")).toThrow(/not a valid/);
  expect(() => adopt("match", "wrong")).toThrow(/not found/);
  storage.update_workflow(workflow_id, { thread_id: "" });
  expect(() => adopt("match")).toThrow(/different thread/);
  storage.update_workflow(workflow_id, { thread_id: "thread", execution_operation_id: "executing" });
  expect(() => adopt("match")).toThrow(/already started/);
  expect(storage.list_workflow_events(workflow_id)).toEqual([]);
});

it("does not offer or adopt a plan from another project on a reused thread", () => {
  const { config, storage, root, project, project_id, workflow_id, turn, artifact, status, adopt } = fixture();
  const other = join(root, "other");
  mkdirSync(other);
  config.bind_projects({ [project_id]: project, other });
  turn("candidate");
  artifact("candidate");
  turn("foreign", { project_id: "other", project_path: other });
  turn("moved", { project_path: other });
  for (const id of ["foreign", "moved", "no-receipt"]) artifact(id);
  turn("official", { updated_at: now_iso() });
  expect(status().workflowObservation.candidatePlans).toMatchObject([{ turnId: "candidate" }]);
  for (const id of ["foreign", "moved", "no-receipt"]) {
    expect(() => adopt(id)).toThrow(/project/);
    expect(storage.get_workflow(workflow_id)?.plan_turn_id).toBe("official");
  }
  expect(adopt("candidate")).toMatchObject({ phase: "plan_ready", planTurnId: "candidate" });
});

it("rejects a stale official plan before status, approval or forced execution", async () => {
  const { config, service, storage, root, project, project_id, workflow_id, turn, artifact, status } = fixture();
  const other = join(root, "other");
  mkdirSync(other);
  config.bind_projects({ [project_id]: project, other });
  turn("official", { project_id: "other", project_path: other });
  artifact("official");
  turn("later", { updated_at: now_iso() });
  expect(() => status()).toThrow(/project/);
  for (const name of ["codex_approve_plan", "codex_execute_plan", "codex_submit_task"]) {
    const result = await service.call(name, { workflow_id, force: true, operation_type: "execute_plan", message: "Implement it" });
    expect(result).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
    expect(JSON.stringify(result)).not.toContain(plan);
  }
  expect(storage.list_operation_scheduling()).toEqual([]);
  expect(storage.list_prompt_submissions()).toEqual([]);
});

it("picks the same completed plan as approval without reordering plan history", () => {
  const { storage, turn, status, artifact } = fixture({ latest_plan_hash: "stale", latest_plan_item_id: "first" });
  turn("official");
  artifact("official", "first", { item_id: "first" });
  artifact("official", plan, { item_id: "second" });
  artifact("official", "late preview", { item_id: "third", status: "in_progress", completed_at: null, updated_at: now_iso() });
  artifact("official", "other thread", { item_id: "fourth", thread_id: "elsewhere" });
  artifact("candidate", "stale candidate", { item_id: "old" });
  artifact("candidate", plan, { item_id: "new" });
  expect(status()).toMatchObject({
    latestPlan: { itemId: "second" }, latestPlanItemId: "second", latestPlanHash: plan_hash_for_text(plan),
    workflowObservation: { candidatePlans: [{ turnId: "candidate", planHash: plan_hash_for_text(plan) }] },
    plans: [{ itemId: "first" }, { itemId: "second" }, { itemId: "third" }],
  });
  expect(storage.get_latest_plan_for_turn("official")?.item_id).toBe("second");

  // Completion order need not match the order in which previews appeared.
  artifact("official", plan, { item_id: "first", completed_at: "2026-06-02T13:00:00+00:00" });
  expect(status()).toMatchObject({
    latestPlan: { itemId: "first" }, planTurn: { latestPlan: { itemId: "first" } },
    plans: [{ itemId: "first" }, { itemId: "second" }, { itemId: "third" }],
  });
  expect(storage.get_latest_plan_for_turn("official")?.item_id).toBe("first");
});

it("keeps untruncated assistant fallback and plan identity despite tiny display budgets", () => {
  const { storage, turn, status } = fixture();
  const long = "<proposed_plan>" + "build ".repeat(140) + "</proposed_plan>";
  turn("official", { final_message: long });
  expect(status().latestPlan).toBeNull();
  const refreshed = status({ refresh_live: true, message_max_chars: 500 });
  expect(refreshed).toMatchObject({
    phase: "plan_ready", latestPlan: { truncated: true, quality: "valid_plan" }, latestPlanHash: plan_hash_for_text(long),
  });
  expect(storage.get_latest_plan_for_turn("official")?.text).toBe(long);
  expect(status().latestPlan.markdown).toBe(long);
  expect(status().latestPlanHash).toBe(refreshed.latestPlanHash);
});

it("requires a completed valid plan before approval, then queues only one execution across request IDs", () => {
  const { service, workflow_id, artifact, storage, turn, status } = fixture();
  const approve = (args: Payload = {}) => service.workflows.codex_approve_plan({ workflow_id, ...args });
  expect(() => approve()).toThrow(/no completed/);
  turn("official");
  artifact("official", "Permission denied");
  expect(() => approve()).toThrow(/not a valid/);
  artifact("official");
  expect(status()).toMatchObject({ phase: "plan_ready", nextRecommendedAction: "execute_plan" });
  const output_schema = { type: "object", required: ["summary"], additionalProperties: false, properties: { summary: { type: "string" } } };
  const first = approve({ client_request_id: "one", output_schema });
  expect(first).toMatchObject({ phase: "executing", idempotent: false, latestPlanHash: plan_hash_for_text(plan) });
  const id = first.executionOperationId;
  expect(id).toBeTruthy();
  expect(approve({ client_request_id: "two" })).toMatchObject({
    idempotent: true, idempotencyScope: "approve", executionOperationId: id, executionClientRequestId: "one",
  });
  expect(() => approve({ client_request_id: "two", approval_policy: "never" })).toThrow("different permission request");
  expect(storage.list_operation_scheduling()).toHaveLength(1);
  expect(storage.list_workflow_events(workflow_id).filter(e => e.event_type === "plan_approved")).toHaveLength(1);
  const queued = storage.get_operation(id)!;
  const request = operation_request_from_row(queued);
  expect(request).toMatchObject({ operation_type: "execute_plan", message: "Implement the plan.", _output_schema: output_schema });
  const structured = { summary: "complete" };
  turn("execute", { final_message: JSON.stringify(structured) });
  storage.update_operation(id, { thread_id: "thread", turn_id: "execute", status: "running", phase: "running" });
  const completed = status({ refresh_live: true });
  expect(completed).toMatchObject({
    phase: "completed", nextRecommendedAction: "read_final_report", pollRecommended: false, executionTurnId: "execute",
    finalReport: { structured, structuredStatus: "parsed", schemaHash: request.output_schema_hash },
  });
  expect(completed.latestReportHash).toBeTruthy();
  expect(storage.get_workflow(workflow_id)?.latest_report_hash).toBe(completed.latestReportHash);
});

it("does not mutate workflow rows on passive completion; active refresh stores the full settled output", () => {
  const { storage, turn, status, workflow_id } = fixture({
    execution_turn_id: "exec", phase: "executing", status: "executing", plan_turn_id: "",
  });
  const text = "long ".repeat(140).trim();
  turn("exec", { final_message: text });
  const before = storage.get_workflow(workflow_id);
  const passive = status({ message_max_chars: 500, include_events: false });
  expect(passive).toMatchObject({ phase: "completed", finalReport: { truncated: true }, timestampSource: "operation_or_turn_fallback" });
  expect(passive).not.toHaveProperty("events");
  expect(storage.get_workflow(workflow_id)).toEqual(before);
  expect(storage.list_workflow_events(workflow_id)).toHaveLength(0);
  const active = status({ refresh_live: true, message_max_chars: 500 });
  const row = storage.get_workflow(workflow_id)!;
  expect(JSON.parse(row.final_report_json).text).toBe(text);
  expect(active.latestReportHash).toBe(passive.latestReportHash);
  expect(status().finalReport.text).toBe(text);
  const updatedAt = row.updated_at;
  status({ refresh_live: true });
  expect(storage.get_workflow(workflow_id)?.updated_at).toBe(updatedAt);
});

it("does not promote an interrupted plan or return a stale report from another attempt", () => {
  const { storage, workflow_id, thread_id, turn, status } = fixture({
    plan_operation_id: "interrupted", latest_report_hash: "old", final_report_json: JSON.stringify({
      threadId: "thread", turnId: "previous", text: "stale",
    }),
  });
  storage.create_operation({
    operation_id: "interrupted", client_request_id: "failed-plan", operation_type: "start_chat", workflow_id, thread_id,
    turn_id: "official", phase: "interrupted", status: "interrupted", completed_at: now, created_at: now, updated_at: now, request_json: "{}",
  });
  turn("official", { final_message: plan });
  expect(status({ refresh_live: true })).toMatchObject({ phase: "failed", latestPlan: null, finalReport: null, latestReportHash: null });
  turn("new", { result_source: "artifact" });
  storage.update_workflow(workflow_id, { execution_turn_id: "new", phase: "executing", status: "executing" });
  expect(status()).toMatchObject({ phase: "completed", finalReport: null, latestReportHash: null, nextRecommendedAction: "inspect_session_result" });
});

it("prioritizes pending user input and surfaces an orphaned turn once the interaction is gone", () => {
  const { turn, storage, status, thread_id } = fixture();
  turn("official", { status: "unknown_after_app_server_exit" });
  const interactions = new PendingInteractionManager(storage);
  interactions.create({
    params: { threadId: thread_id, turnId: "official", questions: [{ id: "q", question: "Continue?" }] },
    method: TOOL_USER_INPUT_METHOD, process_generation: 1, app_server_request_id: 7, timeout_seconds: 60,
  });
  expect(status()).toMatchObject({
    phase: "waiting_for_user_input", pendingInteractions: [{ kind: "user_input" }], nextRecommendedAction: "answer_pending_interaction",
  });
  interactions.orphan_live({ process_generation: 1, reason: "exit" });
  expect(status()).toMatchObject({ phase: "orphaned_after_app_server_exit", nextRecommendedAction: "inspect_diagnostics" });
});

it("takes an inline plan through two real fixture turns without duplicating execution on repeat approval", async () => {
  const { service, storage, project_id } = service_fixture();
  const app = await service.app();
  const calls = vi.spyOn(app, "turn_start");
  const started = await service.call("codex_start_plan_workflow", {
    project_id, message: "plan this change", client_request_id: "start", sandbox: "read-only",
  });
  expect(started).toMatchObject({ phase: "planning", idempotent: false });
  await service.operation_tasks.get(started.planOperationId)?.promise;
  const workflow_id = started.workflowId;
  const status = () => service.call("codex_get_workflow_status", { workflow_id });
  const planning = await status();
  expect(planning).toMatchObject({
    phase: "planning", threadId: "thread", planTurnId: expect.any(String),
    runtimePolicy: { requestedSandbox: "read-only", appliedSandbox: "read-only", appliedSource: "thread/start" },
  });
  const finish = (id: string, item: Payload) => app.tracker.record_event({
    method: "turn/completed", params: { threadId: "thread", turnId: id, turn: { id, status: "completed", items: [item] } },
  });
  const artifact = "Implement and verify the change.";
  finish(planning.planTurnId, { type: "plan", id: "artifact", text: artifact });
  expect(await status()).toMatchObject({
    phase: "plan_ready", latestPlan: { markdown: artifact }, latestPlanHash: plan_hash_for_text(artifact),
    nextRecommendedAction: "execute_plan",
  });
  const approved = await service.call("codex_approve_plan", { workflow_id, client_request_id: "approve" });
  expect(approved).toMatchObject({ phase: "executing", idempotent: false });
  await service.operation_tasks.get(approved.executionOperationId)?.promise;
  const executing = await status();
  expect(executing).toMatchObject({
    phase: "executing", executionTurnId: expect.any(String),
    runtimePolicy: { requestedSandbox: null, appliedSandbox: "workspace-write", appliedSource: "thread/resume" },
    planOperation: { runtimePolicy: { appliedSandbox: "read-only" } },
  });
  expect(executing.executionTurnId).not.toBe(planning.planTurnId);
  const repeated = await service.call("codex_execute_plan", { workflow_id });
  expect(repeated).toMatchObject({ idempotent: true, executionOperationId: approved.executionOperationId });
  finish(executing.executionTurnId, { type: "agentMessage", text: "Implemented." });
  expect(await status()).toMatchObject({
    phase: "completed", pollRecommended: false, finalReport: { text: "Implemented.", turnId: executing.executionTurnId },
  });
  expect(calls.mock.calls.map(([options]) => options.collaboration_mode?.mode)).toEqual(["plan", "default"]);
  expect(storage.list_operations_for_workflow(workflow_id)).toHaveLength(2);
});

it("will not adopt a stale item and then execute a different item from the same turn", () => {
  const { artifact, adopt, status, storage, workflow_id } = fixture();
  const replacement = "<proposed_plan>Replacement plan</proposed_plan>";
  artifact("candidate");
  artifact("candidate", replacement, { item_id: "candidate-replacement", sequence: 2 });
  expect(() => adopt("candidate")).toThrow();
  expect(storage.get_workflow(workflow_id)?.plan_turn_id).toBe("official");
  expect(adopt("candidate", replacement)).toMatchObject({
    planTurnId: "candidate", latestPlanHash: plan_hash_for_text(replacement), latestPlan: { markdown: replacement },
  });
  expect(status().latestPlanHash).toBe(plan_hash_for_text(replacement));
});

it("rejects approval when the plan item arrived before an explicit failure", () => {
  const { service, storage, workflow_id, artifact, turn, status } = fixture();
  turn("official", { status: "interrupted", last_error: "cancelled by operator" });
  artifact("official");
  expect(status().phase).toBe("failed");
  expect(() => service.workflows.codex_approve_plan({ workflow_id })).toThrow();
  expect(storage.list_operation_scheduling()).toHaveLength(0);
});

it("never links approval to an unrelated operation that reused the same client request ID", () => {
  const { service, storage, workflow_id, artifact, turn, project_id } = fixture();
  turn("official");
  artifact("official");
  service.operations.codex_submit_task({
    operation_type: "start_chat", project_id, message: "unrelated", client_request_id: "used",
  });
  expect(() => service.workflows.codex_approve_plan({ workflow_id, client_request_id: "used" })).toThrow();
  expect(storage.get_workflow(workflow_id)?.execution_operation_id).toBeNull();
  expect(storage.list_operation_scheduling()).toHaveLength(1);
});
