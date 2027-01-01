import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { now_iso, sha256, type Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { operation_request_from_row } from "../src/operation_payloads.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";

function client() {
  const fixture = service_fixture({ execution_mode: "client" });
  const { service, project_id } = fixture;
  const args = { operation_type: "start_chat", project_id, message: "Implement this request" };
  const submit = (options: Payload = {}) => service.operations.codex_submit_task({ ...args, ...options });
  return { ...fixture, args, submit };
}

it("records one request, prompt and scheduling row and keeps client polls passive", async () => {
  const { service, storage, submit, args } = client();
  const options = {
    client_request_id: "my request", agent_id: "agent", priority: "HIGH", estimated_cost_class: "heavy",
    resource_keys: [" file   x ", "file x", "file y"], model: "fixture", reasoning_effort: "high",
  };
  const first = submit(options);
  expect(first).toMatchObject({
    ok: true, idempotent: false, status: "queued", operationSource: "durable_queue", pollRecommended: true,
    dedupState: { state: "new" }, slotState: { claimed: false },
    queueState: { queueStatus: "queued", queuedReason: "no_live_worker", resourceKeys: ["file x", "file y"],
      priority: "high", estimatedCostClass: "heavy", agentId: "agent" },
    nextRecommendedAction: "inspect_worker_health",
  });
  const id = first.operationId;
  expect(storage.get_operation_scheduling(id)?.queued_reason).toBe("waiting_for_worker");
  const before = storage.get_operation(id)!;
  expect(operation_request_from_row(before)).toMatchObject({ ...args, model: "fixture", reasoning_effort: "high" });
  expect(submit(options)).toMatchObject({ idempotent: true, idempotencyScope: "operation", operationId: id });
  expect(await service.call("codex_get_operation_status", { operation_id: id })).toMatchObject({ status: "queued" });
  await service.operations.run_operation(id);
  expect(storage.list_operations()).toEqual([before]);
  expect(storage.list_prompt_submissions()).toHaveLength(1);
  expect(storage.list_operation_scheduling()).toHaveLength(1);
  expect(service.app_server).toBeNull();
  expect(service.operation_tasks.size).toBe(0);
});

it.each([true, false])("binds idempotency to both permission fields; rejects denied requests before queueing (inherit=%s)", async inherit_permissions => {
  const { service, project_id, storage } = service_fixture({
    execution_mode: "client", inherit_permissions, allowed_sandboxes: ["read-only", "workspace-write"],
    allowed_approval_policies: ["on-request"],
  });
  const args = { project_id, operation_type: "start_chat", message: "scope", client_request_id: "policy" };
  for (const [field, value] of [["sandbox", "danger-full-access"], ["approval_policy", "never"], ["approval_policy", "never_auto_approve"]]) {
    expect(await service.call("codex_submit_task", { ...args, [field]: value })).toMatchObject({
      error: { code: "CODEX_PERMISSION_DENIED", retryable: false, details: { field } },
    });
  }
  expect(storage.list_operations()).toHaveLength(0);
  expect(storage.list_prompt_submissions()).toHaveLength(0);
  const approved = { ...args, sandbox: "workspace-write" };
  const queued = await service.call("codex_submit_task", approved);
  expect(queued.runtimePolicy).toMatchObject({
    requestedSandbox: "workspace-write", requestedApprovalPolicy: null, effectiveSandbox: "workspace-write",
    effectiveApprovalPolicy: inherit_permissions ? null : "on-request", appliedSandbox: null, appliedApprovalPolicy: null,
  });
  for (const change of [{ sandbox: "read-only" }, { sandbox: null }, { approval_policy: "on-request" }]) {
    expect(await service.call("codex_submit_task", { ...approved, ...change, worker_admission: "existing_only" }))
      .toMatchObject({ error: { code: "INVALID_ARGUMENT", message: expect.stringContaining("permission") } });
  }
  expect(await service.call("codex_submit_task", approved)).toMatchObject({ operationId: queued.operationId, idempotent: true });
  expect(storage.list_operations()).toHaveLength(1);
  expect(service.app_server).toBeNull();
});

it("separates explicit idempotency from exact and fuzzy duplicate protection and disjoint resource keys", async () => {
  const { submit, args, storage, service } = client();
  const message = "Add a new feature and run the focused unit tests when it is ready.";
  const first = submit({ message, resource_keys: ["File:ONE"] });
  const similar = { message: message.replace("it is", "it’s"), resource_keys: ["file:one"] };
  expect(await service.call("codex_submit_task", { ...args, ...similar })).toMatchObject({
    error: { code: "CODEX_DUPLICATE_PROMPT_ACTIVE", details: {
      existingOperationId: first.operationId, existingStatus: "queued", nextRecommendedAction: "poll_existing_turn",
      dedupDecision: { reason: "overlapping_resource_keys", resourceKeysCompared: true, resourceKeyOverlap: ["file:one"] },
    } },
  });
  expect(() => submit({ message: message.toUpperCase() + "  " })).toThrow(/similar prompt/);
  expect(submit({ message, resource_keys: ["file:two"] }).operationId).not.toBe(first.operationId);
  expect(submit({ message, dedup_policy: "idempotency_only" }).operationId).not.toBe(first.operationId);
  expect(storage.list_operations()).toHaveLength(3);
  expect(storage.list_prompt_submissions()).toHaveLength(3);
});

it.each(["codex_app_server", "pi_rpc"])("checks %s admission atomically, without replaying an uncertain request", async runner => {
  const { config, project, root } = service_fixture({ execution_mode: "client", pi_binary_path: process.execPath });
  config.bind_projects({ own: project, other: root });
  const client = new ToolService(config);
  const worker = new CentralWorker(new ToolService(new ServerConfig({ ...config, execution_mode: "worker" })));
  onTestFinished(async () => { await client.close(); await worker.service.close(); });
  const { storage } = client;
  const pulse = (status: string) => worker.heartbeat({ status, role: "worker", last_error: null });
  const submit = (worker_admission: string, args: Payload = {}) => client.call("codex_submit_task", {
    runner, operation_type: "start_chat", project_id: "own", client_request_id: "once", message: "safe", worker_admission, ...args,
  });
  pulse("running");
  expect((await client.call("codex_get_worker_status", { runner })).admission.ready).toBe(true);
  expect((await submit("existing_only")).error).toMatchObject({ code: "CODEX_SUBMISSION_UNCONFIRMED", retryable: true });
  pulse("stopped"); // The worker ceased to be available after the runner's poll.
  const check = client.worker.worker_admission.bind(client.worker);
  const admission = vi.spyOn(client.worker, "worker_admission").mockImplementation(name => {
    expect(storage.connection.isTransaction).toBe(true);
    return check(name);
  });
  expect((await submit("require_compatible")).error).toMatchObject({
    code: "CODEX_WORKER_UNAVAILABLE", details: { reason: "no_live_worker" },
  });
  expect(storage.list_operations()).toEqual([]);
  expect(storage.list_prompt_submissions()).toEqual([]);
  expect(storage.list_operation_scheduling()).toEqual([]);
  pulse("running");
  const first = await submit("require_compatible");
  expect(first).toMatchObject({ status: "queued", idempotent: false });
  const operation = storage.get_operation(first.operationId)!;
  expect(operation_request_from_row(operation)).not.toHaveProperty("worker_admission");
  pulse("stopped");
  expect(await submit("existing_only")).toMatchObject({ operationId: first.operationId, idempotent: true });
  if (runner === "pi_rpc") {
    const reader = new ToolService(new ServerConfig({ ...config, pi_binary_path: null }));
    try {
      expect(await reader.call("codex_submit_task", {
        runner, operation_type: "start_chat", project_id: "own", client_request_id: "once",
        message: "safe", worker_admission: "existing_only",
      })).toMatchObject({ operationId: first.operationId, idempotent: true });
    } finally {
      await reader.close();
    }
  }
  expect((await submit("existing_only", { project_id: "other" })).error.code).toBe("INVALID_ARGUMENT");
  // Simulate a competing insert becoming visible between the two lookups.
  vi.spyOn(storage, "get_operation_by_client_request_id").mockReturnValueOnce(null);
  expect(await submit("require_compatible")).toMatchObject({ operationId: first.operationId, idempotent: true });
  expect(admission).toHaveBeenCalledTimes(2);
  expect(storage.list_operations()).toEqual([operation]);
  expect(storage.list_prompt_submissions()).toHaveLength(1);
  expect(storage.list_operation_scheduling()).toHaveLength(1);
  expect(client.operation_tasks.size + worker.service.operation_tasks.size).toBe(0);
});

it("does not leave a ghost prompt after a failed scheduling write or a retryable SQLite error", async () => {
  const { storage, submit, service, args } = client();
  vi.spyOn(storage, "upsert_operation_scheduling").mockImplementationOnce(() => { throw new Error("disk problem"); });
  expect(() => submit()).toThrow("disk problem");
  expect(storage.list_prompt_submissions()).toEqual([]);
  expect(storage.list_operations()).toEqual([]);
  const create = vi.spyOn(storage, "create_operation").mockImplementation(() => { throw new Error("database is locked"); });
  const request = { ...args, client_request_id: "retained" };
  try {
    expect(await service.call("codex_submit_task", request)).toMatchObject({
      error: { code: "CODEX_STATE_BUSY", retryable: true, details: {
        client_request_id: "retained", operationType: "start_chat", category: "sqlite_busy", submissionState: "not_committed",
      } },
    });
    expect(create).toHaveBeenCalledOnce();
    expect(storage.list_operations()).toEqual([]);
    expect(storage.list_prompt_submissions()).toEqual([]);
    expect(storage.list_operation_scheduling()).toEqual([]);
  } finally {
    create.mockRestore();
  }
  expect(submit(request)).toMatchObject({ clientRequestId: "retained", status: "queued", idempotent: false });
});

it("exhausts a single SQLite wait budget before submission and can submit the same request after release", async () => {
  const { service, storage, args } = client();
  const request = { ...args, client_request_id: "locked" };
  service.catalog.get_project(args.project_id);
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    const result = await service.call("codex_submit_task", request);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(result.error).toMatchObject({
      code: "CODEX_STATE_BUSY", retryable: true, details: {
        category: "sqlite_busy", submissionState: "not_committed", client_request_id: "locked",
      },
    });
    expect(result.error.details.lockWaitMs).toBeGreaterThan(0);
    expect(result.error.details.retryCount).toBeGreaterThanOrEqual(0);
    expect(result.error.details.operationId).toBeUndefined();
    expect(storage.list_operations()).toEqual([]);
    expect(storage.list_prompt_submissions()).toEqual([]);
    expect(storage.list_operation_scheduling()).toEqual([]);
  } finally {
    writer.close();
  }
  const submitted = await service.call("codex_submit_task", request);
  expect(submitted).toMatchObject({ status: "queued", idempotent: false });
  expect(await service.call("codex_submit_task", request)).toMatchObject({
    operationId: submitted.operationId, idempotent: true,
  });
  expect(storage.list_operations()).toHaveLength(1);
});

it("never reports a committed or concurrently inserted request as not_committed on a later Busy", async () => {
  const { service, storage, args } = client();
  const request = { ...args, client_request_id: "committed" };
  const busy = () => { throw new Error("database is locked"); };
  const expectAmbiguous = async () => {
    const result = await service.call("codex_submit_task", request);
    expect(result.error).toMatchObject({ code: "CODEX_STATE_BUSY", retryable: true, details: { category: "sqlite_busy" } });
    expect(result.error.details.submissionState).toBeUndefined();
    expect(storage.list_operations()).toHaveLength(1);
  };
  vi.spyOn(service.operations, "operation_status_payload").mockImplementationOnce(busy);
  await expectAmbiguous(); // COMMIT succeeded; only status rendering failed.
  vi.spyOn(storage, "get_operation_by_client_request_id").mockReturnValueOnce(null);
  vi.spyOn(service.operations, "ensure_operation_scheduling").mockImplementationOnce(busy);
  await expectAmbiguous(); // Concurrent request visible only inside the transaction.
  expect(await service.call("codex_submit_task", { ...request, worker_admission: "existing_only" }))
    .toMatchObject({ idempotent: true, operationId: storage.list_operations()[0].operation_id });
});

it("rejects unsupported task, selection, schema, image, steering and fork combinations before any durable write", async () => {
  const { service, args, storage, root } = client();
  const outside = join(root, "private.png");
  writeFileSync(outside, "not allowed");
  const fork = { operation_type: "fork_thread", source_thread_id: "source", message: null };
  const steer = { operation_type: "steer_turn", thread_id: "thread", expected_turn_id: "turn" };
  for (const options of [
    { worker_admission: "unknown" }, { worker_admission: "existing_only" },
    { operation_type: "other" }, { runner: "other" }, { runner: "pi_rpc" }, { provider: "wrong" },
    { operation_type: "execute_plan" }, { operation_type: "send_message" }, { message: "  " },
    { thread_mode: "continue_thread" }, { priority: "urgent" }, { estimated_cost_class: "other" },
    { resource_keys: 1 }, { resource_keys: "" }, { resource_keys: [1] }, { resource_keys: [{}] },
    { resource_keys: [""] }, { resource_keys: ["x".repeat(301)] }, { resource_keys: Array(51).fill("same") },
    { resource_keys: Array.from({ length: 51 }, (_, i) => String(i)) }, { dedup_policy: "skip" },
    { output_schema: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false } },
    { input_items: {} }, { input_items: ["image"] }, { input_items: [{ type: "text" }] },
    { input_items: [{ type: "localImage", path: outside }] }, { input_items: [{ type: "image", url: "file:///secret" }] },
    { ...steer, sandbox: "workspace-write" }, { ...steer, approval_policy: "never" },
    { sandbox: {} }, { approval_policy: "bad" }, { ...fork, fork_config: { profile: "override" } },
    { ...steer, model: "other" }, { ...steer, input_items: [] }, { ...steer, output_schema: {} },
    { ...fork, reasoning_effort: "high" }, { ...fork, input_items: [] }, { ...fork, output_schema: {} }, { ...fork, fork_config: 1 },
  ]) {
    const result = await service.call("codex_submit_task", { ...args, ...options });
    expect(result.error?.code, JSON.stringify(options)).toBe("INVALID_ARGUMENT");
  }
  expect(storage.list_prompt_submissions()).toEqual([]);
  expect(storage.list_operations()).toEqual([]);
  expect(service.app_server).toBeNull();
});

it("does not enqueue a missing cwd through a link outside the allowed roots", () => {
  const { project, root, submit, storage } = client();
  const alias = join(project, "alias");
  symlinkSync(root, alias, "junction");
  expect(() => submit({ cwd: join(alias, "future") })).toThrow(/outside the allowlist/);
  expect(storage.list_operations()).toEqual([]);
  expect(storage.list_prompt_submissions()).toEqual([]);
});

it("includes image descriptors in deduplication but never exposes raw images, URLs, or schemas in status", async () => {
  const { service, args, storage, project } = client();
  const path = join(project, "private.png");
  writeFileSync(path, "image");
  const url = "https://example.invalid/image.jpg?signature=not-public";
  const schema = {
    type: "object", additionalProperties: false, required: ["test_field"], properties: { test_field: { type: "string" } },
  };
  const input_items = [{ type: "localImage", path: "private.png" }, { type: "image", url, detail: "high" }];
  const request = { ...args, input_items, output_schema: schema };
  const first = await service.call("codex_submit_task", request);
  expect(first).toMatchObject({
    status: "queued", inputItemState: { count: 2, imageUrlCount: 1, localImageCount: 1 },
    outputSchemaState: { provided: true, parseStatus: "pending" },
  });
  const durable = operation_request_from_row(storage.get_operation(first.operationId)!);
  expect(durable._input_items).toEqual([
    { type: "text", text: args.message }, { type: "localImage", path, detail: "auto" }, input_items[1],
  ]);
  expect(durable._output_schema).toEqual(schema);
  expect(first.requestSummary.outputSchemaHash).toEqual(first.outputSchemaState.schemaHash);
  expect(JSON.stringify(first)).not.toMatch(/private\.png|not-public|test_field/);
  expect((await service.call("codex_submit_task", request)).error.code).toBe("CODEX_DUPLICATE_PROMPT_ACTIVE");
  writeFileSync(path, "replacement bytes");
  const next = await service.call("codex_submit_task", request);
  expect(next.inputItemState.dedupHash).not.toBe(first.inputItemState.dedupHash);
  expect(storage.list_operations()).toHaveLength(2);
});

it.each([
  ["completed", "done", "auto", true, true],
  ["completed", "", "auto", true, false],
  ["failed", "partial", "auto", true, false],
  ["completed", "done", "new_thread", true, false],
  ["completed", "done", "auto", false, false],
] as const)("historical %s result %j, mode %s, explicit opt-in %s -> continue %s", (status, text, thread_mode, allow, reused) => {
  const { storage, submit, project, project_id } = client();
  const first = submit();
  const now = now_iso();
  const ids = { chat_id: "prior", thread_id: "prior", turn_id: "turn" };
  storage.update_operation(first.operationId, { ...ids, status, updated_at: now, completed_at: now });
  storage.update_prompt_submission_by_operation(first.operationId, { ...ids, status, updated_at: now });
  storage.upsert_tracked_turn({ ...ids, project_id, project_path: project, status, final_message: text,
    started_at: now, completed_at: now, updated_at: now });
  const next = submit({ thread_mode, allow_historical_continuation: allow });
  expect(next.operationType).toBe(reused ? "send_message" : "start_chat");
  expect(next.dedupState.deduplicated).toBe(reused);
  if (reused) expect(next).toMatchObject({
    dedupAction: "continued_existing_chat", originalOperationType: "start_chat", threadId: "prior",
    similarity: 1, existingOperationId: first.operationId, existingTurnId: "turn",
  });
});

it("binds idempotency, alias resolution, replay and status to exact grants for either runtime", async () => {
  const { config, service, project, root, storage } = service_fixture({ execution_mode: "client", pi_binary_path: "pi-not-invoked" });
  const second = join(root, "second"), nested = join(project, "nested");
  mkdirSync(second);
  mkdirSync(nested);
  config.bind_projects({ own: project, second });
  for (const runner of ["codex_app_server", "pi_rpc"]) {
    const args = { operation_type: "start_chat", runner, message: "start", client_request_id: "request-" + runner };
    for (const target of [
      { project_id: "unknown", cwd: project }, { project_id: "own", cwd: second },
      { project_id: "own", cwd: nested }, { project_id: "own", cwd: "relative" }, { cwd: nested }, {},
    ]) expect(() => service.operations.codex_submit_task({ ...args, ...target })).toThrow();
    const started = service.operations.codex_submit_task({ ...args, cwd: project });
    expect(started).toMatchObject({ projectId: "own", status: "queued" });
    if (runner === "pi_rpc") expect(started.acceptedCwdSha256).toBe(sha256(project));
    for (const project_id of ["own", project]) {
      expect(service.operations.codex_submit_task({ ...args, project_id })).toMatchObject({
        idempotent: true, operationId: started.operationId,
      });
    }
    expect(() => service.operations.codex_submit_task({ ...args, project_id: "second" })).toThrow();
    config.bind_projects({ own: second });
    expect(() => service.operations.codex_submit_task({ ...args, project_id: "own" })).toThrow();
    expect(() => service.operations.codex_get_operation_status({ operation_id: started.operationId })).toThrow();
    config.bind_projects({ own: project, second });
  }
  expect(storage.list_operations()).toHaveLength(2);
  expect(service.app_server).toBeNull();
});

it("cannot reassign an unowned thread using a send, plan, steer, or fork", () => {
  const { service, storage, config, root, project } = client();
  const second = join(root, "second");
  mkdirSync(second);
  config.bind_projects({ own: project, other: second });
  const now = now_iso();
  for (const [i, [project_id, project_path]] of [
    ["own", second], ["own", null], ["unknown", project], [null, project], ["other", second],
  ].entries()) {
    const thread_id = "thread-" + i, turn_id = "turn-" + i;
    storage.upsert_tracked_turn({
      thread_id, turn_id, chat_id: thread_id, project_id, project_path, status: "running", started_at: now, updated_at: now,
    });
    for (const action of [
      { operation_type: "send_message", chat_id: thread_id }, { operation_type: "execute_plan", chat_id: thread_id },
      { operation_type: "steer_turn", thread_id, expected_turn_id: turn_id },
      { operation_type: "fork_thread", source_thread_id: thread_id },
    ]) expect(() => service.operations.codex_submit_task({ ...action, message: "prompt", project_id: "own", cwd: project })).toThrow();
  }
  expect(storage.list_operations()).toEqual([]);
});
