import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as logging from "../src/logging_utils.js";
import { McpStorage } from "../src/storage.js";
import { is_sqlite_busy } from "../src/storage_database.js";
import {
  COMMAND_APPROVAL_METHOD, FILE_APPROVAL_METHOD, LEGACY_TOOL_USER_INPUT_METHOD, MCP_ELICITATION_METHOD,
  PERMISSIONS_APPROVAL_METHOD, PendingInteractionManager, TOOL_USER_INPUT_METHOD, build_response_for_answer,
  default_response_for_method, interaction_row_to_tool,
} from "../src/pending_interactions.js";
import { interaction_events } from "./storage_fixture.js";

let storage: McpStorage;
let manager: PendingInteractionManager;
const request = {
  method: COMMAND_APPROVAL_METHOD, app_server_request_id: 15, process_generation: 3, timeout_seconds: 1,
  params: { threadId: "thread", turnId: "turn", command: "echo ok", availableDecisions: ["accept", "decline"] },
};
const generation = { current_process_generation: 3 };

beforeEach(() => {
  storage = new McpStorage(":memory:");
  manager = new PendingInteractionManager(storage);
});
afterEach(() => {
  vi.useRealTimers();
  storage.close();
});

it("accepts only supported decisions or offered decision payloads, and denies by default", () => {
  const method = COMMAND_APPROVAL_METHOD;
  const availableDecisions = ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: [] } }, { decision: "cancel" }];
  const decision = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git status"] } };
  expect(build_response_for_answer(method, { availableDecisions }, { decision_payload: decision })).toEqual({ decision });
  expect(build_response_for_answer(method, { availableDecisions }, { decision: "accept" })).toEqual({ decision: "accept" });
  expect(build_response_for_answer(FILE_APPROVAL_METHOD, {}, { decision: "acceptForSession" })).toEqual({ decision: "acceptForSession" });
  for (const choice of ["allow", "acceptForSession", {}, { unknown: {} }]) {
    expect(() => build_response_for_answer(method, { availableDecisions }, { decision: choice })).toThrow(/decision/i);
  }
  expect(default_response_for_method(method, { availableDecisions })).toEqual({ decision: "cancel" });
  expect(default_response_for_method(method, {})).toEqual({ decision: "decline" });
});

it("validates permission scopes, questions, and MCP elicitation content", () => {
  const permissions = { filesystem: ["write"] };
  expect(build_response_for_answer(PERMISSIONS_APPROVAL_METHOD, {}, { permissions, scope: "session", strict_auto_review: true }))
    .toEqual({ permissions, scope: "session", strictAutoReview: true });
  expect(default_response_for_method(PERMISSIONS_APPROVAL_METHOD, {})).toEqual({ permissions: {}, scope: "turn" });
  expect(() => build_response_for_answer(PERMISSIONS_APPROVAL_METHOD, {}, { permissions, scope: "always" })).toThrow(/scope/);
  expect(build_response_for_answer(MCP_ELICITATION_METHOD, {}, { action: "accept", content: { value: 1 } }))
    .toEqual({ action: "accept", content: { value: 1 }, _meta: null });
  expect(() => build_response_for_answer(MCP_ELICITATION_METHOD, {}, { action: "accept", content: [] })).toThrow(/content/);
  expect(() => build_response_for_answer(LEGACY_TOOL_USER_INPUT_METHOD, { questions: [{ id: "q" }] }, { answers: { other: 2 } }))
    .toThrow(/unknown question ids/);
  expect(default_response_for_method(LEGACY_TOOL_USER_INPUT_METHOD, { questions: [{ id: "q" }] })).toEqual({ answers: { q: { answers: [] } } });
});

it("renders structured and ordinary choices as readable strings in questions and persisted answer schemas", () => {
  const interaction = manager.create({
    ...request, method: TOOL_USER_INPUT_METHOD, params: {
      questions: [{
        id: "q", question: "Continue?",
        options: [{ label: "Yes", description: "proceed" }, { label: "No" }, "Ask later", { value: "other", token: "private" }],
      }],
    },
  });
  const options = ["Yes — proceed", "No", "Ask later", '{"value":"other","token":"[redacted]"}'];
  for (const result of [interaction, manager.list_interactions()[0]]) {
    expect(result.questions[0].options).toEqual(options);
    expect(result.answerSchema.questions[0].options).toEqual(options);
    expect(JSON.stringify(result)).not.toContain("private");
  }
});

it("delivers secrets only to the live waiter and redacts public responses and persisted evidence", async () => {
  const interaction = manager.create({
    ...request, method: TOOL_USER_INPUT_METHOD, params: {
      turnId: "turn", questions: [{ id: "s", question: "Secret?", is_secret: true }, { id: "q", question: "Visible?" }],
      nested: [{ authorization: "private" }],
    },
  });
  expect(interaction).toMatchObject({
    kind: "user_input", prompt: "Secret?\nVisible?", riskSummary: { secretQuestionCount: 1 },
    answerSchema: { type: "question_answers" }, params: { nested: [{ authorization: "[redacted]" }] },
  });
  const id = interaction.interactionId;
  const waiter = manager.wait_for_response(id, request);
  const result = manager.answer(id, { answers: { s: "fixture-secret", q: ["a", "b"] } }, generation);
  expect(await waiter).toEqual({ answers: { s: { answers: ["fixture-secret"] }, q: { answers: ["a", "b"] } } });
  expect(result).toMatchObject({
    answered: true, responseRedacted: true, interaction: { status: "answered", terminal: true },
    response: { answers: { s: { answers: ["[redacted]"] } } },
  });
  expect(JSON.stringify([result, storage.get_pending_interaction(id), interaction_events(storage, id)])).not.toContain("fixture-secret");
  expect(() => manager.answer(id, {}, generation)).toThrow(/no longer answerable/);
  expect(storage.count_pending_interactions()).toBe(0);
});

it("rejects a stale or non-owning process and preserves generation-matched orphan evidence", async () => {
  const { interactionId: id } = manager.create(request);
  expect(manager.list_interactions({ thread_id: "thread", turn_id: "turn" })).toHaveLength(1);
  expect(() => new PendingInteractionManager(storage).answer(id, {}, generation)).toThrow(/not live/);
  expect(() => manager.answer(id, {}, { current_process_generation: 4 })).toThrow(/previous/);
  const waiter = manager.wait_for_response(id, request);
  manager.orphan_live({ process_generation: 4, reason: "other" });
  expect(storage.count_pending_interactions()).toBe(1);
  manager.orphan_live({ process_generation: 3, reason: "exit" });
  await expect(waiter).rejects.toThrow("exit");
  expect(manager.list_interactions()[0]).toMatchObject({ status: "orphaned_after_app_server_exit", lastError: "exit" });
  expect(interaction_events(storage, id).map(e => e.event_type)).toEqual(["orphaned", "created"]);
});

it("auto-declines on timeout and never accepts an answer after expiry", async () => {
  vi.useFakeTimers();
  const { interactionId: id } = manager.create(request);
  const waiter = manager.wait_for_response(id, request);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await waiter).toEqual({ decision: "decline" });
  expect(manager.list_interactions()[0]).toMatchObject({ status: "auto_declined", autoResolved: true });
  expect(interaction_events(storage, id).map(e => e.event_type)).toEqual(["auto_declined", "created"]);
  const expired = manager.create(request);
  await vi.advanceTimersByTimeAsync(1000);
  expect(() => manager.answer(expired.interactionId, { decision: "accept" }, generation)).toThrow(/expired/);
  expect(interaction_row_to_tool(storage.get_pending_interaction(expired.interactionId)!)).toMatchObject({ status: "expired", terminal: true });
});

it("does not let a late human answer suppress the live server's timeout decline", async () => {
  vi.useFakeTimers();
  const frames: unknown[] = [];
  const { interactionId: id } = manager.create({
    ...request, params: { threadId: "thread" },
    send_response: async (response, _redacted, reserve) => { reserve(); frames.push(response); },
  });
  const waiter = manager.wait_for_response(id, request);
  vi.setSystemTime(Date.now() + 1100);
  expect(() => manager.answer(id, { decision: "accept" }, generation)).toThrow(/expired/);
  expect(manager.list_interactions()[0]).toMatchObject({
    status: "pending", terminal: false, answerWindowExpired: true, recommendedAction: "inspect_diagnostics",
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await waiter).toEqual({ decision: "decline" });
  expect(frames).toEqual([{ decision: "decline" }]);
  expect(storage.get_pending_interaction(id)?.status).toBe("auto_declined");
});

it("retains both handoffs when a real writer outlasts the receipt deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "response-lock-"));
  storage = new McpStorage(join(dir, "state.db"));
  manager = new PendingInteractionManager(storage);
  const frames: unknown[] = [];
  const writer = new DatabaseSync(storage.path);
  try {
    for (const turn_id of ["manual", "automatic"]) storage.upsert_tracked_turn({
      turn_id, thread_id: "thread", status: "running", process_generation: 3,
    });
    const { interactionId: manual } = manager.create({
      ...request, method: TOOL_USER_INPUT_METHOD,
      params: { threadId: "thread", turnId: "manual", questions: [{ id: "q", isSecret: true }] },
      send_response: async (response, _redacted, reserve) => {
        reserve();
        frames.push(response);
        writer.exec("BEGIN IMMEDIATE");
      },
    });
    const { interactionId: automatic } = manager.create({
      ...request, app_server_request_id: 16, params: { ...request.params, turnId: "automatic" },
      send_response: async (response, _redacted, reserve) => { reserve(); frames.push(response); },
    });
    const waiters = Promise.allSettled([manual, automatic].map(id => manager.wait_for_response(id, request)));
    expect(() => manager.answer(manual, { answers: { other: "no" } }, generation)).toThrow(/unknown question ids/);
    const [answer] = await Promise.allSettled([manager.answer(manual, { answers: { q: "secret-answer" } }, generation)]);
    expect(answer.status === "rejected" && is_sqlite_busy(answer.reason)).toBe(true);
    const delivered = await waiters;
    expect(frames).toEqual([{ answers: { q: { answers: ["secret-answer"] } } }, { decision: "decline" }]);
    expect(delivered).toEqual(frames.map(value => ({ status: "fulfilled", value })));
    expect(storage.count_pending_interactions()).toBe(2);
    expect(() => manager.answer(manual, { answers: {} }, generation)).toThrow(/not live/);
    writer.exec("ROLLBACK");
    storage.update_tracked_turn_status("manual", { status: "completed", updated_at: "now", completed_at: "now" });
    manager.expire_settled_turn("manual");
    expect(storage.get_pending_interaction(manual)).toMatchObject({ status: "answered", response_redacted: 1 });
    expect(JSON.stringify(storage.get_pending_interaction(manual))).not.toContain("secret-answer");
    expect(manager.server_resolved({ threadId: "thread", requestId: 16 }, 4)).toBeUndefined();
    expect(storage.get_pending_interaction(automatic)?.status).toBe("pending");
    expect(() => storage.transaction(() => {
      manager.server_resolved({ threadId: "thread", requestId: 16 }, 3);
      throw new Error("discard outer event");
    })).toThrow("discard outer event");
    expect(storage.get_pending_interaction(automatic)?.status).toBe("pending");
    expect(manager.server_resolved({ threadId: "thread", requestId: 16 }, 3)).toMatchObject({ turnId: "automatic" });
    expect(storage.get_pending_interaction(automatic)).toMatchObject({ status: "auto_declined", auto_resolved: 1 });
    expect(manager.list_interactions().map(row => row.recommendedAction)).toEqual(["none", "none"]);
    manager.expire_settled_turn("manual");
    manager.server_resolved({ threadId: "thread", requestId: 16 }, 3);
    expect(interaction_events(storage, manual).map(row => row.event_type)).toEqual(["answered", "created"]);
    expect(interaction_events(storage, automatic).map(row => row.event_type)).toEqual(["auto_declined", "created"]);
    expect(frames).toHaveLength(2);
  } finally {
    writer.close();
    storage.close();
    rmSync(dir, { recursive: true });
  }
}, 15_000);

it.each(["monitor", "exit", "expired", "new_generation"])("reconciles only the pending, original handoff on %s", async mode => {
  const frames: unknown[] = [];
  const { interactionId: id } = manager.create({
    ...request, params: { threadId: "thread" },
    send_response: async (response, _redacted, reserve) => { reserve(); frames.push(response); },
  });
  const waiter = manager.wait_for_response(id, request);
  vi.spyOn(storage, "persist_receipt").mockRejectedValueOnce(new Error("database is locked"));
  await expect(manager.answer(id, { decision: "accept" }, generation)).rejects.toThrow("database is locked");
  expect(await waiter).toEqual({ decision: "accept" });
  if (mode === "expired") storage.update_pending_interaction(id, { status: "expired", event_type: "expired" });
  if (mode === "new_generation") storage.run("UPDATE pending_interactions SET process_generation = 4 WHERE interaction_id = ?", [id]);
  if (mode === "exit") manager.orphan_live({ process_generation: 3, reason: "shutdown" });
  expect(manager.flush_responses()).toEqual(mode === "monitor" ? [{ threadId: "thread", turnId: null }] : []);
  expect(manager.flush_responses()).toEqual([]);
  const expected = mode === "expired" ? "expired" : mode === "new_generation" ? "pending" : "answered";
  expect(storage.get_pending_interaction(id)?.status).toBe(expected);
  expect(interaction_events(storage, id).filter(row => row.status === "answered")).toHaveLength(expected === "answered" ? 1 : 0);
  expect(frames).toEqual([{ decision: "accept" }]);
});

it("never projects a reservation with an unconfirmed write as a delivered answer", async () => {
  const send_response = vi.fn(async (_response, _redacted, reserve) => { reserve(); throw new Error("broken pipe"); });
  const { interactionId: id } = manager.create({ ...request, params: { threadId: "thread" }, send_response });
  const waiter = manager.wait_for_response(id, request);
  await expect(manager.answer(id, { decision: "accept" }, generation)).rejects.toThrow("broken pipe");
  await expect(waiter).rejects.toThrow("broken pipe");
  expect(() => manager.answer(id, { decision: "accept" }, generation)).toThrow("not live");
  expect(manager.flush_responses()).toEqual([]);
  manager.orphan_live({ process_generation: 3, reason: "exit" });
  expect(storage.get_pending_interaction(id)?.status).toBe("orphaned_after_app_server_exit");
  expect(send_response).toHaveBeenCalledOnce();
});

it.each(["initial", "deferred", "nested"])("isolates and recovers %s receipt failure without replaying delivered responses", async phase => {
  vi.useFakeTimers();
  const diagnostic = vi.spyOn(logging, "worker_event").mockImplementation(() => {});
  const frames: number[] = [];
  const [bad, good] = [1, 2].map(id => manager.create({
    ...request, app_server_request_id: id, params: { threadId: "thread-" + id },
    send_response: async (_response, _redacted, reserve) => { reserve(); frames.push(id); },
  }).interactionId);
  if (phase === "nested") {
    // Fail the second statement, after the row has already been updated.
    storage.run(`CREATE TRIGGER reject_one BEFORE INSERT ON pending_interaction_events
      WHEN NEW.interaction_id IN
        (SELECT interaction_id FROM pending_interactions WHERE app_server_request_id = '1')
      BEGIN SELECT RAISE(ABORT, 'reject answer'); END`);
  } else {
    storage.run(`CREATE TRIGGER reject_one BEFORE UPDATE ON pending_interactions
      WHEN OLD.app_server_request_id = '1' BEGIN SELECT RAISE(ABORT, 'reject answer'); END`);
  }
  const waiting = Promise.all([bad, good].map(id => manager.wait_for_response(id, request)));
  const persist = storage.persist_receipt.bind(storage);
  const receipts = vi.spyOn(storage, "persist_receipt");
  if (phase === "initial") receipts.mockImplementationOnce(persist);
  else receipts.mockRejectedValueOnce(new Error("database is locked"));
  receipts.mockRejectedValueOnce(new Error("database is locked"));
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(await waiting).toEqual([{ decision: "decline" }, { decision: "decline" }]);
    if (phase === "nested") await persist(() => {
      expect(manager.server_resolved({ threadId: "thread-1", requestId: 1 }, 3)).toBeUndefined();
      storage.run("UPDATE pending_interactions SET last_error = 'outer event' WHERE interaction_id = ?", [bad]);
    });
    if (phase === "nested") expect(storage.get_pending_interaction(bad)?.last_error).toBe("outer event");
    expect(manager.flush_responses()).toEqual([{ threadId: "thread-2", turnId: null }]);
    expect(manager.flush_responses()).toEqual([]);
    expect(storage.get_pending_interaction(bad)).toMatchObject({ status: "receipt_pending", response_json: null, resolved_at: null });
    expect(manager.list_interactions().find(row => row.interactionId === bad)).toMatchObject({
      status: "receipt_pending", terminal: false, recommendedAction: "inspect_diagnostics",
    });
    expect(manager.list_interactions({ status: "pending" })).toEqual([]);
    expect(storage.count_pending_interactions()).toBe(0);
    expect(interaction_events(storage, bad).map(row => row.event_type)).toEqual(["created"]);
    expect(storage.get_pending_interaction(good)?.status).toBe("auto_declined");
    expect(interaction_events(storage, good).map(row => row.event_type)).toEqual(["auto_declined", "created"]);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith("interaction_receipt_failed",
      expect.objectContaining({ interaction_id: bad, sqlite_code: 1811 }));
    expect(() => manager.answer(bad, { decision: "accept" }, generation)).toThrow();
    manager.orphan_live({ process_generation: 3, reason: "exit" });
    storage.run("DROP TRIGGER reject_one");
    const owner = phase === "initial" ? new PendingInteractionManager(storage) : manager;
    expect(owner.flush_responses()).toEqual([{ threadId: "thread-1", turnId: null }]);
    expect(manager.flush_responses()).toEqual([]);
    expect(storage.get_pending_interaction(bad)).toMatchObject({ status: "auto_declined", auto_resolved: 1 });
    expect(interaction_events(storage, bad).map(row => row.event_type)).toEqual(["auto_declined", "created"]);
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(frames).toEqual([1, 2]);
  } finally { diagnostic.mockRestore(); }
});

it("keeps a delivered manual answer redacted and unanswerable while its receipt is rejected", async () => {
  const frames: unknown[] = [];
  storage.upsert_tracked_turn({ turn_id: "turn", thread_id: "thread", status: "running", process_generation: 3 });
  const { interactionId: id } = manager.create({
    ...request, method: TOOL_USER_INPUT_METHOD,
    params: { threadId: "thread", turnId: "turn", questions: [{ id: "q", isSecret: true }] },
    send_response: async (response, _redacted, reserve) => { reserve(); frames.push(response); },
  });
  const waiter = manager.wait_for_response(id, request);
  storage.run(`CREATE TRIGGER reject_answer BEFORE UPDATE ON pending_interactions
    BEGIN SELECT RAISE(ABORT, 'reject answer'); END`);
  const answer = { answers: { q: "secret-answer" } };
  await expect(manager.answer(id, answer, generation)).rejects.toMatchObject({ errcode: 1811 });
  expect(await waiter).toEqual(frames[0]);
  expect(storage.pending_for_turn(storage.get_tracked_turn("turn")!)).toEqual([]);
  expect(storage.get_pending_interaction(id)?.status).toBe("receipt_pending");
  expect(() => manager.answer(id, answer, generation)).toThrow(/no longer answerable/);
  expect(JSON.stringify(storage.deferred_interaction_receipts())).not.toContain("secret-answer");
  storage.run("DROP TRIGGER reject_answer");
  expect(manager.flush_responses()).toEqual([{ threadId: "thread", turnId: "turn" }]);
  expect(storage.get_pending_interaction(id)).toMatchObject({ status: "answered", response_redacted: 1 });
  expect(storage.get_latest_status_snapshot("interaction_receipt")).toBeNull();
  expect(JSON.stringify([interaction_events(storage, id), storage.get_pending_interaction(id)])).not.toContain("secret-answer");
  expect(frames).toHaveLength(1);
});
