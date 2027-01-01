import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "../src/codex_app_server.js";
import { command_delivery } from "../src/command_delivery.js";
import { ServerConfig } from "../src/config.js";
import { PROBE_AFTER_MS } from "../src/execution_observation.js";
import { McpStorage } from "../src/storage.js";
import { fixture_executable, remove_fixture } from "./service_fixture.js";
import { fixture_directory } from "./temp_fixture.js";

let root: string, storage: McpStorage, config: ServerConfig, client: CodexAppServerClient;
const overrides = { approval_policy: "never", sandbox_policy: { type: "workspaceWrite" }, model: "custom" };
beforeEach(() => {
  root = fixture_directory("codex app server ");
  config = new ServerConfig({
    projects_root: root, state_db_path: join(root, "state.sqlite"), codex_home: join(root, ".codex"),
    codex_binary_path: fixture_executable(root, "codex_app_server"), approval_response_timeout_seconds: 2,
  });
  storage = new McpStorage(config.state_db_path);
  config.bind_projects({ project: root });
  client = new CodexAppServerClient(config, storage);
});
afterEach(async () => {
  await client.stop();
  storage.close();
  await remove_fixture(root);
});

function start_turn(prompt: string) {
  return client.turn_start({
    ...overrides, thread_id: "thread", chat_id: "chat", cwd: root, effort: "high", summary: "auto",
    input_items: [{ type: "text", text: prompt }],
  });
}

function command() {
  return { check: vi.fn(), before_send: vi.fn(), mark: vi.fn() };
}

it("sends an interrupt and an answer without draining unrelated turn or request receipts", async () => {
  config.approval_response_timeout_seconds = 20;
  const { turn } = await start_turn("hold");
  const { turn: approval } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  // Hold the completion promises after commit, so the only possible
  // blocker is the app-server's receipt barrier, not the SQLite writer.
  const gate = Promise.withResolvers<void>();
  const persist = storage.persist_receipt.bind(storage);
  const delayed = vi.spyOn(storage, "persist_receipt").mockImplementation(async save => {
    const value = await persist(save);
    await gate.promise;
    return value;
  });
  const interrupt = command(), answer = command();
  try {
    await client.request("finish detached review", {}, 2);
    for (const turnId of [turn.id, approval.id])
      await client.request("turn progress", { threadId: "another", turnId, status: "completed" }, 2);
    await client.request("clear question", { requestId: "another" }, 2);
    await client.request("clear question", { threadId: "another" }, 2);
    expect(client.has_pending_receipts).toBe(true);
    delayed.mockRestore();
    const both = Promise.all([
      client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, delivery: interrupt }),
      client.interactions.answer(interactionId, { decision: "decline", [command_delivery]: answer },
        { current_process_generation: client.process_generation }),
    ]);
    try {
      await vi.waitFor(() => {
        expect(interrupt.mark).toHaveBeenCalledWith("sent");
        expect(answer.mark).toHaveBeenCalledWith("sent");
      });
      expect(client.has_pending_receipts).toBe(true);
    } finally {
      gate.resolve();
      await both;
    }
  } finally {
    delayed.mockRestore();
    gate.resolve();
  }
});

it("bounds same-turn receipt waits by the inline interrupt deadline and by worker cancellation", async () => {
  config.approval_response_timeout_seconds = 20;
  const { turn } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const writer = new DatabaseSync(storage.path);
  const controller = new AbortController();
  const answer = { ...command(), signal: controller.signal };
  const writes = vi.spyOn(client.process!.stdin, "write");
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("turn progress", {}, 4);
    expect(client.has_pending_receipts).toBe(true);
    const stopped = vi.fn(), elapsed = vi.fn();
    const interrupt = client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, timeout_seconds: 0.05 }).catch(elapsed);
    const reply = Promise.resolve(client.interactions.answer(interactionId,
      { decision: "accept", [command_delivery]: answer }, { current_process_generation: client.process_generation })).catch(stopped);
    controller.abort(new Error("worker shutting down"));
    try {
      await vi.waitFor(() => {
        expect(stopped).toHaveBeenCalledWith(controller.signal.reason);
        expect(elapsed).toHaveBeenCalledWith(expect.objectContaining({ code: "CODEX_TIMEOUT" }));
      });
      expect(client.has_pending_receipts).toBe(true);
    } finally {
      writer.exec("ROLLBACK");
      await Promise.all([interrupt, reply]);
    }
    await vi.waitFor(() => expect(client.has_pending_receipts).toBe(false));
    expect(answer.before_send).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalledWith(expect.stringMatching(/turn\/interrupt|"decision"/), expect.any(Function));
    expect(storage.get_tracked_turn(turn.id)?.interrupt_json).toBeNull();
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
  } finally { writer.close(); }
});

it("charges time spent on a same-turn receipt against the subsequent interrupt RPC", async () => {
  const { turn } = await start_turn("interrupt timeout");
  const gate = Promise.withResolvers<void>();
  const persist = storage.persist_receipt.bind(storage);
  vi.spyOn(storage, "persist_receipt").mockImplementationOnce(async save => {
    const value = await persist(save);
    await gate.promise;
    return value;
  });
  await client.request("turn progress", {}, 2);
  const delivery = command(), failed = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const pending = client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, timeout_seconds: 1, delivery }).catch(failed);
    await vi.advanceTimersByTimeAsync(700);
    expect(delivery.before_send).not.toHaveBeenCalled();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(delivery.before_send).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(301);
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: "CODEX_TIMEOUT" }));
    await pending;
  } finally {
    gate.resolve();
    vi.useRealTimers();
  }
});

it("awaits serverRequest/resolved for this request even when it has no turnId", async () => {
  config.approval_response_timeout_seconds = 20;
  await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const delivery = command();
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("clear question", {}, 4);
    expect(client.has_pending_receipts).toBe(true);
    writer.exec("ROLLBACK");
    // The writer is gone but the clear has not finished retrying yet.
    const reply = client.interactions.answer(interactionId, { decision: "accept", [command_delivery]: delivery },
      { current_process_generation: client.process_generation });
    await expect(reply).rejects.toMatchObject({ code: "CODEX_PENDING_INTERACTION_UNAVAILABLE" });
    expect(delivery.before_send).not.toHaveBeenCalled();
    expect(storage.get_pending_interaction(interactionId)).toMatchObject({ status: "expired", last_error: "server_request_resolved" });
  } finally { writer.close(); }
});

it.each([
  ["missed completion", true], ["probe error", true], ["probe canceled", true],
  ["foreign cwd", false], ["duplicate turns", false], ["foreign item", false],
  ["idle", false], ["out of order", false],
] as const)("after a lost observation, blocks only a matching terminal snapshot: %s", async (prompt, terminal) => {
  const gate = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const { turn } = await client.turn_start({
      ...overrides, thread_id: "thread", cwd: root, project_id: "project", effort: "high", summary: "auto",
      input_items: [{ type: "text", text: prompt }],
    });
    vi.spyOn(storage, "persist_receipt").mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error("lost probe receipt");
    });
    await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
    await vi.waitFor(() => expect(client.has_pending_receipts).toBe(true));
    const delivery = command();
    const pending = client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, delivery });
    expect(delivery.before_send).not.toHaveBeenCalled();
    gate.resolve();
    if (terminal) {
      await expect(pending).rejects.toThrow("not live");
      expect(delivery.before_send).not.toHaveBeenCalled();
    } else {
      await expect(pending).resolves.toMatchObject({ method: "turn/interrupt" });
      expect(delivery.before_send).toHaveBeenCalledOnce();
    }
    expect(storage.get_tracked_turn(turn.id)?.status).toBe(terminal ? "running" : "interrupted");
  } finally {
    gate.resolve();
    vi.useRealTimers();
  }
});

it.each(["out of order", "foreign progress"])("checks probe freshness even when SQLite drops %s activity", async prompt => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const writer = new DatabaseSync(storage.path);
  try {
    const { turn } = await client.turn_start({
      ...overrides, thread_id: "thread", cwd: root, project_id: "project", effort: "high", summary: "auto",
      input_items: [{ type: "text", text: prompt }],
    });
    writer.exec("BEGIN IMMEDIATE");
    await vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
    await vi.waitFor(() => expect(client.has_pending_receipts).toBe(true), { timeout: 3000 });
    expect(client.status_snapshot({ include_recent_events: true }).recentEvents).toContainEqual(
      expect.objectContaining({ method: "item/started" }));
    writer.exec("ROLLBACK");
    await vi.waitFor(() => expect(client.has_pending_receipts).toBe(false));
    const current = storage.get_tracked_turn(turn.id)!;
    if (prompt === "foreign progress") {
      expect(current.status).toBe("completed");
      expect(current.final_message).toBe("restored answer");
    } else {
      expect(current.status).toBe("running");
      expect(current.completed_at).toBeNull();
      await expect(client.turn_interrupt({ thread_id: "thread", turn_id: turn.id })).resolves.toMatchObject({ method: "turn/interrupt" });
    }
  } finally {
    writer.close();
    vi.useRealTimers();
  }
});

it("does not replay an unconfirmed interrupt, and binds a late ACK only once to its own command", async () => {
  const { turn } = await start_turn("interrupt late ack");
  const target = { thread_id: "thread", turn_id: turn.id, timeout_seconds: 0.05 };
  const delivery = command();
  await expect(client.turn_interrupt({ ...target, delivery })).rejects.toMatchObject({ code: "CODEX_TIMEOUT" });
  expect(delivery.before_send).toHaveBeenCalledOnce();
  expect(delivery.mark.mock.calls).toEqual([["sent"]]);
  const duplicate = command();
  await expect(client.turn_interrupt({ ...target, delivery: duplicate })).resolves.toEqual({ alreadyRequested: true });
  expect(duplicate.before_send).not.toHaveBeenCalled();
  expect(duplicate.mark).not.toHaveBeenCalled();
  await client.request("release/receipt", {}, 2);
  await client.request("release/receipt", {}, 2);
  expect(delivery.mark.mock.calls).toEqual([["sent"], ["acknowledged"]]);
  const current = storage.get_tracked_turn(turn.id)!;
  expect(current.status).toBe("running");
  const interrupt = JSON.parse(current.interrupt_json);
  expect(interrupt).toMatchObject({ requestedAt: expect.any(String), acknowledgedAt: expect.any(String) });
  expect(interrupt.rejectedAt).toBeUndefined();
  expect(storage.list_app_server_events().filter(e => e.method === "turn/interrupt")).toHaveLength(1);
});

it("only permits a new interrupt after a proven pre-write refusal or an explicit runtime rejection", async () => {
  const { turn } = await start_turn("interrupt rejected");
  const target = { thread_id: "thread", turn_id: turn.id };
  const declined = command();
  declined.before_send.mockImplementation(() => { throw new Error("expired command"); });
  await expect(client.turn_interrupt({ ...target, delivery: declined })).rejects.toThrow("expired command");
  expect(declined.mark).not.toHaveBeenCalled();
  expect(storage.get_tracked_turn(turn.id)?.interrupt_json).toBeNull();
  for (let attempt = 0; attempt < 2; attempt++) {
    const delivery = command();
    await expect(client.turn_interrupt({ ...target, delivery })).rejects.toMatchObject({ details: { rpcRejected: true } });
    expect(delivery.mark.mock.calls).toEqual([["sent"], ["rejected"]]);
    expect(storage.get_tracked_turn(turn.id)?.status).toBe("running");
  }
  expect(storage.list_app_server_events().filter(e => e.method === "turn/interrupt")).toHaveLength(2);
});

it("records handoff once even when the matching ACK precedes the stream callback", async () => {
  const { turn } = await start_turn("interrupt ack");
  const delivery = command();
  const stdin = client.process!.stdin;
  const write = stdin.write.bind(stdin);
  const release = Promise.withResolvers<void>();
  vi.spyOn(stdin, "write").mockImplementationOnce((chunk, callback: BufferEncoding | ((error?: Error | null) => void)) => {
    if (typeof callback !== "function") throw new Error("Expected the write callback.");
    return write(chunk, error => { void release.promise.then(() => callback(error)); });
  });
  const pending = client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, delivery });
  try {
    await vi.waitFor(() => expect(delivery.mark).toHaveBeenCalledWith("acknowledged"));
    expect(delivery.mark.mock.calls).toEqual([["sent"], ["acknowledged"]]);
  } finally {
    release.resolve();
    await pending;
  }
  expect(delivery.mark.mock.calls).toEqual([["sent"], ["acknowledged"]]);
});

it("waits for a received completion before dispatch and persists a real interrupt ACK across a writer lock", async () => {
  const writer = new DatabaseSync(storage.path);
  try {
    const { turn } = await start_turn("hold");
    writer.exec("BEGIN IMMEDIATE");
    await client.request("finish", {}, 4);
    expect(client.has_pending_receipts).toBe(true);
    expect(storage.get_tracked_turn(turn.id)?.status).toBe("running");
    const stale = command();
    const attempt = client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, delivery: stale });
    writer.exec("ROLLBACK");
    await expect(attempt).rejects.toThrow("not live");
    expect(stale.before_send).not.toHaveBeenCalled();
    expect(storage.get_tracked_turn(turn.id)?.status).toBe("completed");

    const current = await start_turn("interrupt ack");
    const delivery = command();
    delivery.mark.mockImplementation(stage => {
      if (stage === "sent") writer.exec("BEGIN IMMEDIATE");
    });
    const interrupt = client.turn_interrupt({ thread_id: "thread", turn_id: current.turn.id, delivery });
    await vi.waitFor(() => expect(delivery.mark).toHaveBeenCalledWith("acknowledged"), { timeout: 3000 });
    writer.exec("ROLLBACK");
    await interrupt;
    const active = storage.get_tracked_turn(current.turn.id)!;
    expect(active.status).toBe("running");
    expect(JSON.parse(active.interrupt_json)).toMatchObject({ acknowledgedAt: expect.any(String) });
  } finally { writer.close(); }
});

it("single-flights concurrent initialization and handles out-of-order, large and malformed frames", async () => {
  expect(client.status_snapshot()).toMatchObject({ running: false, started: false, processGeneration: 0 });
  const [slow, fast, large] = await Promise.all([
    client.request("slow", { slow: true }, 1), client.request("thread/list", { cwd: root }, 60), client.request("large", {}, 1),
  ]);
  expect(slow).toMatchObject({ params: { slow: true }, _processGeneration: 1 });
  expect(fast).toMatchObject({ params: { cwd: root }, _processGeneration: 1 });
  expect(large).toMatchObject({ text: "Σ".repeat(150_000) });
  expect(client.initialize_result).toMatchObject({
    params: { protocolVersion: "2025-01-10", clientInfo: { name: "codex-control-plane-mcp" }, capabilities: { experimentalApi: true } },
    home: config.codex_home, database: config.state_db_path, cwd: root, _requestId: 1,
  });
  expect(client.status_snapshot()).toMatchObject({ running: true, pendingRequests: 0, processGeneration: 1 });
  const events = storage.list_app_server_events();
  expect(events.filter(e => e.method === "initialize")).toHaveLength(1);
  expect(events.every(e => e.process_generation === 1)).toBe(true);
  expect(events.findIndex(e => e.method === "initialized")).toBeLessThan(events.findIndex(e => e.method === "slow"));
});

it("omits inherited fields and sends explicit permissions in the correct thread and turn wire formats", async () => {
  const start = await client.thread_start({
    cwd: root, model: "custom", reasoning_effort: "high", approval_policy: null, sandbox_policy: null,
  });
  expect(start.params).toEqual({
    cwd: root, serviceName: "codex-control-plane-mcp", model: "custom", config: { model_reasoning_effort: "high" },
  });
  const resume = await client.thread_resume("thread", root, 3, { model: "custom", reasoning_effort: "high" });
  expect(resume.params).toEqual({ threadId: "thread", cwd: root, model: "custom", config: { model_reasoning_effort: "high" } });
  const explicit = await client.thread_start({ ...overrides, cwd: root });
  expect(explicit.params).toMatchObject({ approvalPolicy: "never", sandbox: "workspace-write" });
  expect(explicit.params).not.toHaveProperty("sandboxPolicy");
  expect((await client.thread_resume("thread", root, 3, { sandbox_policy: { type: "dangerFullAccess" } })).params)
    .toEqual({ threadId: "thread", cwd: root, sandbox: "danger-full-access" });
  expect(() => client.thread_fork({ thread_id: "thread", config: { default_permissions: "other" } })).toThrow("fork_config");
  const fork = await client.thread_fork({
    thread_id: "thread", cwd: root, approval_policy: "never", sandbox: "workspace-write", config: { model_reasoning_effort: "high" },
  });
  expect(fork.params).toEqual({
    threadId: "thread", cwd: root, ephemeral: false, approvalPolicy: "never", sandbox: "workspace-write",
    config: { model_reasoning_effort: "high" },
  });
  const started = await start_turn("hold");
  expect(started.params).toEqual({
    threadId: "thread", cwd: root, model: "custom", effort: "high", summary: "auto", input: [{ type: "text", text: "hold" }],
    approvalPolicy: "never", sandboxPolicy: overrides.sandbox_policy,
  });
  expect(storage.get_tracked_turn(started.turn.id)).toMatchObject({
    status: "running", process_generation: 1, request_id: String(started._requestId), chat_id: "chat", project_path: root,
  });
  await client.turn_interrupt({ thread_id: "thread", turn_id: started.turn.id });
  expect(storage.get_tracked_turn(started.turn.id)?.status).toBe("interrupted");
  config.allowed_sandboxes = ["read-only"];
  expect(() => client.thread_start({ ...overrides, cwd: root })).toThrow("Local policy denies sandbox");
  expect(() => client.thread_fork({ thread_id: "thread", sandbox: "workspace-write" })).toThrow("Local policy denies sandbox");
  await expect(start_turn("must not run")).rejects.toThrow("Local policy denies sandbox");
});

it("tracks start/steer, late registration, snapshots and first-message delivery", async () => {
  const done = await start_turn("immediate");
  expect(storage.get_tracked_turn(done.turn.id)).toMatchObject({ status: "completed", final_message: "already done" });
  const held = await start_turn("hold");
  const result = await client.turn_steer({
    thread_id: "thread", expected_turn_id: held.turn.id, input_items: [{ type: "text", text: "finish" }], client_user_message_id: "msg",
  });
  expect(result.params).toMatchObject({ expectedTurnId: held.turn.id, clientUserMessageId: "msg" });
  await vi.waitFor(() => expect(storage.get_last_tracked_turn_messages(held.turn.id, 1, "thread"))
    .toMatchObject([{ text: "finish" }]));
  await client.request("thread/read", { threadId: "thread" }, 60);
  expect(storage.get_tracked_turn("snapshot")).toMatchObject({ status: "completed", final_message: "restored" });
  expect(client.status_snapshot({ include_recent_events: true }).recentEvents.at(-1).method).toBe("turn/completed");
});

it("bounds a burst of progress and audit writes without skipping the terminal receipt", async () => {
  const { turn } = await start_turn("hold");
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    await client.request("progress burst", {}, 10);
    expect(performance.now() - start).toBeLessThan(2500);
    expect(storage.get("PRAGMA busy_timeout")).toEqual({ timeout: 100 });
    expect(client.has_pending_receipts).toBe(true);
    expect(client.status_snapshot({ include_recent_events: true }).recentEvents
      .filter((event: { method: string }) => event.method === "item/agentMessage/delta")).toHaveLength(6);
  } finally { writer.close(); }
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)).toMatchObject({
    status: "completed", final_message: "after burst",
  }), { timeout: 3000 });
  await start_turn("hold");
  await client.request("progress burst", {}, 2);
  expect(storage.list_app_server_events().filter(event => event.method === "item/agentMessage/delta")).toHaveLength(6);
}, 15_000);

it("drains the terminal turn/start receipt before its owner's exit under a real writer lock", async () => {
  await client.start();
  const writer = new DatabaseSync(storage.path);
  writer.exec("BEGIN IMMEDIATE");
  const receipt = start_turn("terminal receipt");
  try {
    await vi.waitFor(() => expect(client.status_snapshot().lastExit?.exitCode).toBe(0), { timeout: 3500 });
    expect(storage.get("SELECT 1 FROM tracked_turns")).toBeNull();
  } finally { writer.close(); }
  const { turn } = await receipt;
  await client.stop();
  expect(storage.get_tracked_turn(turn.id)).toMatchObject({
    process_generation: 1, status: "completed", final_message: "one answer",
  });
});

it("orders final items, completion and exit before a replacement generation when SQLite is busy", async () => {
  config.approval_response_timeout_seconds = 30;
  const pending = await start_turn("ask");
  const { turn } = await start_turn("hold");
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await expect(client.request("exit after finish", {}, 4)).rejects.toMatchObject({ code: "CODEX_APP_SERVER_UNAVAILABLE" });
    expect(storage.get_tracked_turn(turn.id)?.status).toBe("running");
    expect(storage.get_tracked_turn(pending.turn.id)?.status).toBe("waiting_for_user_input");
  } finally { writer.close(); }
  await client.start();
  expect(client.process_generation).toBe(2);
  expect(storage.get_tracked_turn(turn.id)).toMatchObject({
    status: "completed", process_generation: 1, final_message: "delivered before exit",
  });
  expect(storage.get_tracked_turn(pending.turn.id)).toMatchObject({
    process_generation: 1, status: "unknown_after_app_server_exit",
  });
  expect(storage.list_pending_interactions({ turn_id: pending.turn.id })[0]?.status).toBe("orphaned_after_app_server_exit");
  const next = await start_turn("hold");
  expect(storage.get_tracked_turn(next.turn.id)).toMatchObject({ process_generation: 2, status: "running" });
});

it("applies a delayed turn receipt exactly once even with a duplicate frame during writer contention", async () => {
  await client.start();
  await expect(client.turn_start({
    ...overrides, thread_id: "thread", effort: "high", summary: "auto", cwd: root,
    input_items: [{ type: "text", text: "hold start receipt" }], timeout_seconds: 0.1,
    before_write: (requestId, generation) => {
      storage.create_operation({
        operation_id: "sent", operation_type: "start_chat", thread_id: "thread", request_json: "{}",
        status: "running", phase: "recovery_pending", app_server_generation: generation,
        execution_json: JSON.stringify({ requestId }), created_at: "then", updated_at: "then", attempt_count: 1,
      });
    },
  })).rejects.toMatchObject({ code: "CODEX_TIMEOUT" });
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("release/receipt", {}, 4);
    await client.request("release/receipt", {}, 4);
    expect(storage.get_operation("sent")?.turn_id).toBeNull();
    expect(client.has_pending_receipts).toBe(true);
  } finally { writer.close(); }
  await vi.waitFor(() => expect(client.has_pending_receipts).toBe(false), { timeout: 3000 });
  const row = storage.get_operation("sent")!;
  expect(row).toMatchObject({ attempt_count: 1, turn_id: expect.any(String), app_server_generation: 1 });
  expect(storage.get_tracked_turn(row.turn_id)).toMatchObject({
    process_generation: 1, status: "completed", final_message: "late receipt, one turn",
  });
  expect(storage.count_tracked_turn_messages(row.turn_id, "thread")).toBe(1);
});

it("reserves one answer at the write boundary and reports it only after the stream handoff", async () => {
  config.approval_response_timeout_seconds = 10;
  const { turn } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const answer = (delivery: ReturnType<typeof command>) => client.interactions.answer(interactionId, {
    decision: "decline", [command_delivery]: delivery,
  }, { current_process_generation: client.process_generation });
  const expired = command();
  expired.before_send.mockImplementation(() => { throw new Error("no longer claimed"); });
  await expect(answer(expired)).rejects.toThrow("no longer claimed");
  expect(expired.mark).not.toHaveBeenCalled();
  expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");

  const writer = new DatabaseSync(storage.path);
  try {
    const delivery = command();
    delivery.mark.mockImplementation(stage => {
      if (stage === "sent") writer.exec("BEGIN IMMEDIATE");
    });
    const result = answer(delivery);
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
    await vi.waitFor(() => expect(delivery.mark).toHaveBeenCalledWith("sent"), { timeout: 3000 });
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
    const duplicate = command();
    await expect(async () => answer(duplicate)).rejects.toThrow("already");
    expect(duplicate.before_send).not.toHaveBeenCalled();
    writer.exec("ROLLBACK");
    expect(await result).toMatchObject({ answered: true, interaction: { status: "answered" } });
    expect(delivery.mark.mock.calls).toEqual([["sent"]]);
    await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)?.final_message).toBe("decline"), { timeout: 3000 });
  } finally { writer.close(); }
});

it("reconciles a delivered answer after a long writer without another notification or response", async () => {
  config.approval_response_timeout_seconds = 30;
  const { turn } = await start_turn("silent approval");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const writer = new DatabaseSync(storage.path);
  const delivery = command();
  delivery.mark.mockImplementation(() => writer.exec("BEGIN IMMEDIATE"));
  try {
    await expect(client.interactions.answer(interactionId, { decision: "decline", [command_delivery]: delivery },
      { current_process_generation: client.process_generation })).rejects.toMatchObject({ errcode: 5 });
    expect(delivery.mark.mock.calls).toEqual([["sent"]]);
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
    expect(() => client.interactions.answer(interactionId, { decision: "accept" },
      { current_process_generation: client.process_generation })).toThrow();
  } finally { writer.close(); }
  await vi.waitFor(() => expect(storage.get_pending_interaction(interactionId)?.status).toBe("answered"),
    { timeout: 12_000, interval: 100 });
  expect(storage.get_tracked_turn(turn.id)?.status).toBe("running");
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 1 });
}, 25_000);

it("flushes delivered answers before orphaning on exit if the disconnect write was busy", async () => {
  await start_turn("silent approval");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  vi.spyOn(storage, "persist_receipt").mockRejectedValueOnce(new Error("database is locked"));
  await expect(client.interactions.answer(interactionId, { decision: "decline" },
    { current_process_generation: client.process_generation })).rejects.toThrow("database is locked");
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 1 });
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    const stopping = client.stop();
    await vi.waitFor(() => expect(client.has_pending_receipts).toBe(true), { timeout: 3500 });
    writer.exec("ROLLBACK");
    await stopping;
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("answered");
  } finally { writer.close(); }
}, 12_000);

it("finishes the original inline exit after a writer outlasts both the answer and the final cleanup", async () => {
  config.approval_response_timeout_seconds = 30;
  const { turn } = await start_turn("silent approval");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const writer = new DatabaseSync(storage.path);
  const delivery = command();
  delivery.mark.mockImplementation(() => writer.exec("BEGIN IMMEDIATE"));
  try {
    await expect(client.interactions.answer(interactionId, { decision: "accept", [command_delivery]: delivery },
      { current_process_generation: client.process_generation })).rejects.toMatchObject({ errcode: 5 });
    expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 1 });
    await client.stop();
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
    expect(storage.get_tracked_turn(turn.id)?.status).toBe("waiting_for_approval");
  } finally { writer.close(); }
  await vi.waitFor(() => expect(storage.get_pending_interaction(interactionId)?.status).toBe("answered"),
    { timeout: 5000, interval: 100 });
  expect(storage.get_tracked_turn(turn.id)?.status).toBe("unknown_after_app_server_exit");
  expect(client.running).toBe(false);
  expect(delivery.mark.mock.calls).toEqual([["sent"]]);
}, 25_000);

it("never sends an approval after the target completed while SQLite was locked", async () => {
  config.approval_response_timeout_seconds = 10;
  const { turn } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("finish", {}, 4);
    expect(client.has_pending_receipts).toBe(true);
    const delivery = command();
    const result = client.interactions.answer(interactionId, {
      decision: "accept", [command_delivery]: delivery,
    }, { current_process_generation: client.process_generation });
    writer.exec("ROLLBACK");
    await expect(result).rejects.toMatchObject({ code: "CODEX_PENDING_INTERACTION_UNAVAILABLE" });
    expect(delivery.before_send).not.toHaveBeenCalled();
    expect(delivery.mark).not.toHaveBeenCalled();
    expect(storage.get_pending_interaction(interactionId)).toMatchObject({ status: "expired", response_json: null });
    expect(storage.get_tracked_turn(turn.id)).toMatchObject({ status: "completed", final_message: "late completion" });
  } finally { writer.close(); }
});

it.each([
  [{ status: "inProgress" }, false],
  [{ threadId: "other", status: "completed" }, false],
  [{ turn: { id: "other" }, status: "failed" }, false],
  [{ status: { type: "error" } }, true],
] as const)("limits lost turn updates to matching terminal evidence: %j", async (update, terminal) => {
  const { turn } = await start_turn("hold");
  vi.spyOn(storage, "persist_receipt").mockRejectedValueOnce(new Error("database is locked"));
  await client.request("turn progress", update, 2);
  await vi.waitFor(() => expect(client.has_pending_receipts).toBe(false));
  const delivery = command();
  const dispatch = client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, delivery });
  if (terminal) {
    await expect(dispatch).rejects.toThrow("not live");
    expect(delivery.before_send).not.toHaveBeenCalled();
  } else {
    await expect(dispatch).resolves.toMatchObject({ method: "turn/interrupt" });
    expect(delivery.before_send).toHaveBeenCalledOnce();
  }
});

it("does not dispatch from stale rows after a writer outlasts the receipt budget", async () => {
  config.approval_response_timeout_seconds = 30;
  await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const { turn } = await start_turn("hold");
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("clear question", {}, 4);
    await client.request("finish", {}, 4);
    expect(client.has_pending_receipts).toBe(true);
    await vi.waitFor(() => expect(client.has_pending_receipts).toBe(false), { timeout: 8000 });
  } finally { writer.close(); }
  expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
  expect(storage.get_tracked_turn(turn.id)?.status).toBe("running");
  const answer = command();
  const interrupt = command();
  await expect(async () => client.interactions.answer(interactionId, {
    decision: "accept", [command_delivery]: answer,
  }, { current_process_generation: client.process_generation })).rejects.toMatchObject({ code: "CODEX_PENDING_INTERACTION_UNAVAILABLE" });
  await expect(client.turn_interrupt({ thread_id: "thread", turn_id: turn.id, delivery: interrupt }))
    .rejects.toMatchObject({ code: "CODEX_SEND_FAILED" });
  expect(answer.before_send).not.toHaveBeenCalled();
  expect(interrupt.before_send).not.toHaveBeenCalled();
  const next = await start_turn("hold");
  await client.turn_interrupt({ thread_id: "thread", turn_id: next.turn.id });
  expect(storage.get_tracked_turn(next.turn.id)?.status).toBe("interrupted");
}, 15_000);

it("coalesces duplicate live requests and rejects a consumed request without replaying its decision", async () => {
  config.approval_response_timeout_seconds = 10;
  await start_turn("silent approval");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [row] = storage.list_pending_interactions();
  await client.request("repeat question", {}, 2);
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 0, errors: [] });
  await client.interactions.answer(row.interaction_id, { decision: "accept" }, { current_process_generation: client.process_generation });
  await client.request("repeat question", {}, 2);
  await vi.waitFor(async () => expect(await client.request("answer count", {}, 2)).toMatchObject({
    answers: 1, errors: [{ id: row.app_server_request_id, code: -32000 }],
  }));
  expect(storage.list_pending_interactions()).toMatchObject([{ status: "answered" }]);
});

it("preserves a pending request across turn/started and the matching start receipt", async () => {
  const { turn } = await start_turn("approval before start");
  expect(storage.get_tracked_turn(turn.id)).toMatchObject({ status: "waiting_for_approval", request_id: expect.any(String) });
  const [row] = storage.list_pending_interactions();
  await client.interactions.answer(row.interaction_id, { decision: "decline" },
    { current_process_generation: client.process_generation });
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 1, errors: [] });
});

it("does not send a registration error and a decision for one live request under a long writer", async () => {
  config.approval_response_timeout_seconds = 20;
  await start_turn("silent approval");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [row] = storage.list_pending_interactions();
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("repeat question", {}, 4);
    await new Promise(resolve => setTimeout(resolve, 5200));
  } finally { writer.close(); }
  await client.interactions.answer(row.interaction_id, { decision: "decline" },
    { current_process_generation: client.process_generation });
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 1, errors: [] });
  expect(storage.list_pending_interactions()).toMatchObject([{ status: "answered" }]);
}, 15_000);

it("reserves the typed request id on its pipe before registration, not once per turn", async () => {
  config.approval_response_timeout_seconds = 20;
  const { turn } = await start_turn("hold");
  const { turn: other } = await client.turn_start({
    ...overrides, thread_id: "other", cwd: root, effort: "high", summary: "auto",
    input_items: [{ type: "text", text: "hold" }],
  });
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("repeat question", { id: "q", turnId: turn.id }, 4);
    await client.request("repeat question", { id: "q", turnId: other.id, threadId: "other" }, 4);
    expect(storage.count_pending_interactions()).toBe(0);
  } finally { writer.close(); }
  await storage.persist_receipt(() => {}); // both registrations have had a chance to run
  expect(storage.list_pending_interactions()).toMatchObject([{ thread_id: "thread", turn_id: turn.id }]);
  expect(await client.request("answer count", {}, 2)).toMatchObject({ errors: [], answers: 0 });
});

it("replies with an error when the preceding turn completion was queued behind a writer", async () => {
  const { turn } = await start_turn("hold");
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("finish", {}, 4);
    await client.request("repeat question", { id: 47 }, 4);
    expect(client.has_pending_receipts).toBe(true);
  } finally { writer.close(); }
  await vi.waitFor(async () => expect(await client.request("answer count", {}, 2)).toMatchObject({
    answers: 0, errors: [{ id: 47, code: -32000 }],
  }), { timeout: 3000 });
  expect(storage.get_tracked_turn(turn.id)).toMatchObject({ status: "completed", final_message: "late completion" });
  expect(storage.list_pending_interactions()).toEqual([]);
});

it("rejects requests targeting another thread or generation on the requesting pipe", async () => {
  const { turn } = await start_turn("hold");
  storage.upsert_tracked_turn({ turn_id: "old", thread_id: "thread", status: "running",
    process_generation: client.process_generation - 1 });
  await client.request("repeat question", { id: "thread-mismatch", threadId: "another" }, 2);
  await client.request("repeat question", { id: "generation-mismatch", turnId: "old" }, 2);
  await vi.waitFor(async () => expect(await client.request("answer count", {}, 2)).toMatchObject({
    answers: 0, errors: [{ id: "thread-mismatch", code: -32000 }, { id: "generation-mismatch", code: -32000 }],
  }));
  expect(storage.get_tracked_turn(turn.id)?.status).toBe("running");
  expect(storage.get_tracked_turn("old")?.status).toBe("running");
  expect(storage.list_pending_interactions()).toEqual([]);
});

it.each(["thread", "unused"])("cannot create or substitute a turn from a question on %s", async threadId => {
  config.approval_response_timeout_seconds = 1;
  const { turn } = await start_turn("hold");
  await client.request("repeat question", { id: "unbound", turnId: "absent", threadId }, 2);
  const [row] = storage.list_pending_interactions();
  expect(storage.get_tracked_turn("absent")).toBeNull();
  await expect(async () => client.interactions.answer(row.interaction_id, { decision: "accept" },
    { current_process_generation: client.process_generation })).rejects.toThrow("no longer active");
  await vi.waitFor(async () => expect(await client.request("answer count", {}, 2)).toMatchObject({
    answers: 0, errors: [{ id: "unbound", code: -32000 }],
  }), { timeout: 2600, interval: 100 });
  expect(storage.get_tracked_turn(turn.id)?.status).toBe("running");
  expect(storage.get_tracked_turn("absent")).toBeNull();
  expect(storage.count_pending_interactions()).toBe(0);
});

it("sends one generic registration error but never retries an uncertain wire response", async () => {
  await start_turn("hold");
  vi.spyOn(storage, "persist_receipt").mockRejectedValueOnce(new Error("private storage failure"));
  await client.request("repeat question", { id: 0 }, 2);
  await vi.waitFor(async () => expect(await client.request("answer count", {}, 2)).toMatchObject({
    answers: 0, errors: [{ id: 0, code: -32603, message: "MCP failed to handle app-server request." }],
  }));
  // The original response may have reached the runtime even on a write error.
  vi.spyOn(client, "respond_success").mockRejectedValueOnce(new Error("uncertain write"));
  await expect(client.request("custom", {}, 0.1)).rejects.toMatchObject({ code: "CODEX_TIMEOUT" });
  expect(client.respond_success).toHaveBeenCalledOnce();
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 0, errors: [{ id: 0 }] });
});

it("does not silently merge a string RPC id into a pending numeric id", async () => {
  config.approval_response_timeout_seconds = 10;
  await start_turn("hold");
  await client.request("repeat question", { id: 12 }, 2);
  await client.request("repeat question", { id: "12" }, 2);
  await vi.waitFor(async () => expect(await client.request("answer count", {}, 2)).toMatchObject({
    answers: 0, errors: [{ id: "12", code: -32000 }],
  }));
  expect(storage.list_pending_interactions()).toMatchObject([{ status: "pending" }]);
});

it("clears only the matching server request without answering or re-opening it on duplicate frames", async () => {
  config.approval_response_timeout_seconds = 1;
  const { turn } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  await client.request("clear question", { threadId: "other" }, 2);
  await client.request("clear question", { requestId: "other" }, 2);
  await client.request("repeat question", {}, 2);
  expect(storage.count_pending_interactions()).toBe(1);
  await client.request("clear question", {}, 2);
  await client.request("clear question", {}, 2);
  await client.request("repeat question", {}, 2);
  expect(storage.get_pending_interaction(interactionId)).toMatchObject({ status: "expired", response_json: null });
  expect(storage.list_pending_interactions()).toHaveLength(1);
  expect(() => client.interactions.answer(interactionId, { decision: "accept" }, { current_process_generation: 1 }))
    .toThrow("no longer answerable");
  await new Promise(resolve => setTimeout(resolve, 1100));
  expect(storage.get_tracked_turn(turn.id)).toMatchObject({ status: "running", final_message: null });
  expect(await client.request("answer count", {}, 2)).toMatchObject({
    answers: 0, errors: [{ id: storage.get_pending_interaction(interactionId)?.app_server_request_id, code: -32000 }],
  });
});

it("routes a secret answer to its own live request but never to the persisted audit trail", async () => {
  const { turn } = await start_turn("ask");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  expect(storage.get_tracked_turn(turn.id)?.status).toBe("waiting_for_user_input");
  const [{ interactionId }] = client.interactions.list_interactions();
  expect(await client.interactions.answer(interactionId, { answers: { q: "hidden-value" } }, { current_process_generation: 1 }))
    .toMatchObject({ answered: true, responseRedacted: true });
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)).toMatchObject({ status: "completed", final_message: "verified" }));
  expect(JSON.stringify(storage.list_app_server_events())).not.toContain("hidden-value");
  expect(JSON.stringify(storage.list_pending_interactions())).not.toContain("hidden-value");
  expect(client.has_active_work()).toBe(false);
});

it("does not bind an old receipt from another request on the same connection", async () => {
  const first = await start_turn("immediate");
  const original = storage.get_tracked_turn(first.turn.id);
  await expect(start_turn("prior receipt")).rejects.toThrow("another request");
  expect(storage.get_tracked_turn(first.turn.id)).toEqual(original);
});

it.each([
  [{ command: "git worktree add -b feature ../new" }, "decline"],
  [{ command: "git status && git -c advice.detachedHead=false worktree add ../new" }, "decline"],
  [{ command: 'git -c user.name="A B" worktree add ../new' }, "decline"],
  [{ command: `/bin/sh -lc 'git -c user.name="A B" worktree add ../new'` }, "decline"],
  [{ command: 'git "-C" "my repo" worktree add ../other' }, "decline"],
  [{ command: 'pwsh -NoProfile -Command "git worktree prune"' }, "decline"],
  [{ command: "cmd.exe /d /c git.exe worktree add feature" }, "decline"],
  [{ command: '/bin/sh -lc \'git -C "repo path" worktree add ../other\'' }, "decline"],
  [{ command: '& "C:\\Program Files\\Git\\bin\\git.exe" worktree remove other', availableDecisions: ["accept", "cancel"] }, "cancel"],
  [{ commandActions: [{ type: "unknown", command: "git worktree move old new" }] }, "decline"],
] as const)("declines Bridge worktree changes before presenting an approval: %j", async (params, decision) => {
  config.bridge_project_ids = { demo: "project" };
  config.approval_response_timeout_seconds = 30;
  const { turn } = await start_turn("approve command:" + JSON.stringify(params));
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)?.final_message).toBe(decision), { timeout: 3000 });
  expect(client.interactions.list_interactions()).toEqual([]);
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 1, errors: [] });
});

it.each([
  [true, "git switch -c feature/worktree"],
  [true, "git commit -m 'Test git worktree support'"],
  [true, "git commit -m 'Document git worktree add'"],
  [true, 'git -c user.name="A B" commit -m "Document git worktree add"'],
  [true, "rg 'git worktree add' docs"],
  [true, "git -C . worktree list --porcelain"],
  [true, `/bin/sh -lc 'git commit -m "Document git worktree add"'`],
  [true, "git add -- src/worktree.ts"],
  [false, "git worktree add ../other"],
] as const)("leaves unrelated approvals pending (Bridge=%s, %s)", async (bridge, command) => {
  if (bridge) config.bridge_project_ids = { demo: "project" };
  config.approval_response_timeout_seconds = 30;
  await start_turn("approve command:" + JSON.stringify({ command }));
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  expect(await client.request("answer count", {}, 2)).toMatchObject({ answers: 0 });
});

it("auto-declines an unanswered approval without blocking unrelated requests", async () => {
  config.approval_response_timeout_seconds = 1;
  const { turn } = await start_turn("approve");
  expect(await client.model_list()).toEqual({ data: [{ id: "fixture" }] });
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)?.final_message).toBe("decline"), { timeout: 2500 });
  expect(client.interactions.list_interactions()[0].status).toBe("auto_declined");
});

it("delivers a single timeout decline when another SQLite writer spans the approval deadline", async () => {
  config.approval_response_timeout_seconds = 1;
  const { turn } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await new Promise(resolve => setTimeout(resolve, 1800));
    expect(storage.get_pending_interaction(interactionId)?.status).toBe("pending");
  } finally { writer.close(); }
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)?.final_message).toBe("decline"), { timeout: 3000 });
  expect(storage.get_pending_interaction(interactionId)).toMatchObject({ status: "auto_declined", auto_resolved: 1 });
  expect(storage.count_tracked_turn_messages(turn.id, "thread")).toBe(1);
  expect(() => client.interactions.answer(interactionId, { decision: "accept" }, { current_process_generation: 1 }))
    .toThrow("no longer answerable");
}, 10_000);

it("does not lose the timeout response when unrelated receipts queue on both sides of the deadline", async () => {
  const { turn } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ expiresAt }] = client.interactions.list_interactions();
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("clear question", { requestId: "other" }, 4);
    expect(client.has_pending_receipts).toBe(true);
    await new Promise(resolve => setTimeout(resolve, Date.parse(expiresAt) + 150 - Date.now()));
    await client.request("clear question", { requestId: "another" }, 4);
  } finally { writer.close(); }
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)?.final_message).toBe("decline"), { timeout: 3000 });
  expect(client.interactions.list_interactions()[0].status).toBe("auto_declined");
}, 10_000);

it("declines the live approval before an unrelated receipt exhausts its write budget", async () => {
  config.approval_response_timeout_seconds = 1;
  const { turn } = await start_turn("approve");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const writes = vi.spyOn(client.process!.stdin, "write");
  const receipts = vi.spyOn(storage, "persist_receipt");
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await client.request("clear question", { requestId: "other" }, 4);
    expect(client.has_pending_receipts).toBe(true);
    // The reply itself creates new receipts while this writer is still
    // holding the lock. Observe the handoff, not a briefly empty queue.
    await vi.waitFor(() => expect(writes).toHaveBeenCalledWith(expect.stringContaining('"decision":"decline"'),
      expect.any(Function)), { timeout: 3500 });
    // Keep the writer until the unrelated clear actually loses its receipt.
    await expect(receipts.mock.results[0].value).rejects.toMatchObject({ errcode: 5 });
  } finally { writer.close(); }
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)?.final_message).toBe("decline"), { timeout: 3000 });
  expect(client.interactions.list_interactions()[0].status).toBe("auto_declined");
  expect(writes.mock.calls.filter(([frame]) => String(frame).includes('"decision":"decline"'))).toHaveLength(1);
  expect(storage.count_tracked_turn_messages(turn.id, "thread")).toBe(1);
}, 15_000);

it("rejects a busy restart, force-orphans live interactions and ignores stale-generation replies", async () => {
  const { turn } = await start_turn("ask");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interactionId }] = client.interactions.list_interactions();
  const options = { start_after_restart: true, timeout_seconds: 3 };
  await expect(client.restart(options)).rejects.toMatchObject({ code: "CODEX_BUSY" });
  const old = client.process?.pid;
  expect(await client.restart({ ...options, force: true })).toMatchObject({
    restarted: true, started: true, beforePid: old, beforeProcessGeneration: 1, processGeneration: 2,
    activeWork: { pendingRequests: 0, activeTurns: [], pendingInteractions: 0 },
  });
  expect(storage.get_pending_interaction(interactionId)?.status).toBe("orphaned_after_app_server_exit");
  expect(storage.get_tracked_turn(turn.id)?.status).toBe("unknown_after_app_server_exit");
  expect(() => client.interactions.answer(interactionId, { answers: {} }, { current_process_generation: 2 })).toThrow("no longer answerable");
  expect(await client.restart({ ...options, start_after_restart: false })).toMatchObject({ restarted: true, started: false, afterPid: null });
});

it("scopes live work and exit cleanup to one app server sharing the same database", async () => {
  config.approval_response_timeout_seconds = 30;
  const peerStorage = new McpStorage(config.state_db_path);
  const peer = new CodexAppServerClient(config, peerStorage);
  try {
    await Promise.all([client.start(), peer.start()]);
    // The fixture derives turn IDs from request IDs. Advance one independently.
    await peer.model_list();
    const first = await start_turn("ask");
    const second = await peer.turn_start({
      ...overrides, thread_id: "thread", chat_id: "chat", cwd: root, effort: "high", summary: "auto",
      input_items: [{ type: "text", text: "ask" }],
    });
    await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(2));
    const [own] = storage.list_pending_interactions({ turn_id: first.turn.id });
    const [other] = storage.list_pending_interactions({ turn_id: second.turn.id });
    await client.stop();
    expect(storage.get_tracked_turn(first.turn.id)?.status).toBe("unknown_after_app_server_exit");
    expect(storage.get_pending_interaction(own.interaction_id)?.status).toBe("orphaned_after_app_server_exit");
    expect(storage.get_tracked_turn(second.turn.id)?.status).toBe("waiting_for_user_input");
    expect(storage.get_pending_interaction(other.interaction_id)?.status).toBe("pending");
    expect(first._processGeneration).not.toBe(second._processGeneration);
    expect(client.has_active_work()).toBe(false);
    expect(peer.has_active_work()).toBe(true);
    await client.restart({ start_after_restart: true, timeout_seconds: 5 });
    expect(client.status_snapshot()).toMatchObject({ activeTurns: [], pendingInteractions: [] });
    expect(client.process_generation).toBeGreaterThan(Math.max(first._processGeneration, second._processGeneration));
    expect(await peer.interactions.answer(other.interaction_id, { answers: { q: "hidden-value" } }, {
      current_process_generation: peer.process_generation,
    })).toMatchObject({ answered: true });
    await vi.waitFor(() => expect(storage.get_tracked_turn(second.turn.id)).toMatchObject({
      status: "completed", final_message: "verified", process_generation: peer.process_generation,
    }));
  } finally {
    await peer.stop();
    peerStorage.close();
  }
});

it("reserves generations beyond legacy receipts and preserves unowned rows across reopen", async () => {
  storage.record_app_server_event("inbound", {}, "then", { process_generation: 40 });
  for (const generation of [41, null]) {
    const id = "legacy-" + generation;
    storage.upsert_tracked_turn({ turn_id: id, thread_id: "earlier", status: "running", process_generation: generation });
    storage.upsert_pending_interaction({
      interaction_id: id, app_server_request_id: id, method: "confirm", status: "pending", params_json: "{}",
      created_at: "then", expires_at: "later", process_generation: generation,
    });
  }
  await client.start();
  const generation = client.process_generation;
  expect(generation).toBeGreaterThan(41);
  await client.stop();
  storage.run("DELETE FROM app_server_events");
  storage.close();
  client = new CodexAppServerClient(config, storage);
  await client.start();
  expect(client.process_generation).toBeGreaterThan(generation);
  await client.stop();
  expect(storage.get_running_tracked_turns().map(row => row.turn_id).sort()).toEqual(["legacy-41", "legacy-null"]);
  expect(storage.list_pending_interactions({ status: "pending" }).map(row => row.interaction_id).sort())
    .toEqual(["legacy-41", "legacy-null"]);
});

it("binds notifications received before registration to the emitting app server", async () => {
  const reply = await client.request("turn/start", { threadId: "thread", input: [{ type: "text", text: "ask" }] });
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ turn_id }] = storage.list_pending_interactions();
  const turn = storage.get_tracked_turn(turn_id);
  expect(turn).toMatchObject({
    process_generation: client.process_generation, status: "waiting_for_user_input",
  });
  expect(reply).toMatchObject({ turn: { id: turn_id }, _requestId: Number(turn?.request_id) });
  await client.stop();
  expect(storage.get_tracked_turn(turn_id)?.status).toBe("unknown_after_app_server_exit");
});

it("rejects conflicting turn ids even on the low-level turn/start path", async () => {
  await expect(client.request("turn/start", { threadId: "thread", input: [{ text: "contradictory receipt" }] }))
    .rejects.toMatchObject({ code: "CODEX_SEND_FAILED" });
  expect(storage.get("SELECT 1 FROM tracked_turns")).toBeNull();
});

it("releases pending requests after protocol errors, timeout, audit failure, write failure and exit", async () => {
  await expect(client.request("fail", {}, 1)).rejects.toThrow("bad request");
  await expect(client.request("timeout", {}, 0.03)).rejects.toMatchObject({ code: "CODEX_TIMEOUT", details: { method: "timeout" } });
  expect(client.active_work_snapshot().pending_requests).toBe(0);
  vi.spyOn(storage, "record_app_server_event").mockImplementation(() => { throw new Error("database locked"); });
  expect(await client.request("thread/list", { cwd: root }, 60)).toMatchObject({ _processGeneration: 1 });
  expect(client.last_error).toContain("audit write failed");
  vi.restoreAllMocks();
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  await expect(client.request("write-fail", cycle, 1)).rejects.toThrow("circular");
  expect(client.active_work_snapshot().pending_requests).toBe(0);
  const { turn } = await start_turn("hold");
  await expect(client.request("exit", {}, 2)).rejects.toMatchObject({ code: "CODEX_APP_SERVER_UNAVAILABLE" });
  // The pending RPC can be rejected on EOF before Node reports the exit.
  await vi.waitFor(() => expect(storage.get_tracked_turn(turn.id)?.status).toBe("unknown_after_app_server_exit"));
  expect(client.status_snapshot()).toMatchObject({ returnCode: 2, lastExit: { exitCode: 2, signal: null } });
  expect(client.active_work_snapshot().pending_requests).toBe(0);
  expect(await client.request("thread/list", { cwd: root }, 60)).toMatchObject({ _processGeneration: 2 });
});

it("cleans up failed launches and initialization timeouts", async () => {
  const original = config.codex_binary_path;
  config.codex_binary_path = join(root, "missing");
  await expect(client.start()).rejects.toMatchObject({ code: "CODEX_APP_SERVER_UNAVAILABLE" });
  if (process.platform !== "win32") {
    writeFileSync(config.codex_binary_path, "not executable");
    await expect(client.start(1)).rejects.toMatchObject({ code: "CODEX_APP_SERVER_UNAVAILABLE" });
    expect(client.running).toBe(false);
  }
  config.codex_binary_path = original;
  writeFileSync(join(root, "no-handshake"), "");
  await expect(client.restart({ start_after_restart: true, timeout_seconds: 0.1 })).rejects.toMatchObject({
    code: "CODEX_TIMEOUT", details: { action: "restart" },
  });
  expect(client.running).toBe(false);
  expect(client.active_work_snapshot().pending_requests).toBe(0);
});

it("maps goals, reviews, runtime probes and generic server requests to Codex wire names", async () => {
  expect(await client.request("custom", {}, 1)).toMatchObject({ _requestId: 2 });
  expect((await client.thread_goal_set("t", { objective: null, status: "paused", token_budget: 9 })).params)
    .toEqual({ threadId: "t", status: "paused", tokenBudget: 9 });
  expect(await client.thread_goal_clear("t")).toEqual({ cleared: true });
  expect(await client.review_start({ thread_id: "t", target: { type: "custom" } })).toMatchObject({
    method: "review/start", params: { threadId: "t", target: { type: "custom" } },
  });
  expect(await client.permission_profile_list({ cwd: root, limit: 5 })).toMatchObject({
    method: "permissionProfile/list", params: { cwd: root, limit: 5 },
  });
  expect(await client.windows_sandbox_readiness()).toMatchObject({ method: "windowsSandbox/readiness", params: null });
  expect(await client.skills_list({ cwds: [root], force_reload: true })).toMatchObject({ params: { cwds: [root], forceReload: true } });
  expect(await client.account_read()).toMatchObject({ method: "account/read", params: { refreshToken: false } });
});
