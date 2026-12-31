import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpStorage } from "../src/storage.js";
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
