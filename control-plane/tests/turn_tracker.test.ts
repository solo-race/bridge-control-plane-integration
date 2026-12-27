import { afterEach, beforeEach, expect, it } from "vitest";
import type { Payload } from "../src/common.js";
import { McpStorage } from "../src/storage.js";
import { TurnTracker, visible_turn_last_error } from "../src/turn_tracker.js";

let storage: McpStorage;
let tracker: TurnTracker;
const ids = { turn_id: "turn", thread_id: "thread" };
const received_at = "2026-05-25T00:00:02+00:00";
const params = { turnId: "turn", threadId: "thread" };
function event(method: string, fields: Payload = {}) {
  tracker.record_event({ method, params: { ...params, ...fields } }, { received_at });
}
function status(id = "turn", overrides = {}) {
  return tracker.get_turn_status(id, { last_messages: 10, message_max_chars: 8000, ...overrides })!;
}
beforeEach(() => {
  storage = new McpStorage(":memory:");
  tracker = new TurnTracker(storage);
  tracker.register_turn({ ...ids, started_at: "2026-05-25T00:00:01+00:00", process_generation: 1 });
});
afterEach(() => storage.close());

it("resolves every waiter once and mirrors only visible messages to the hook journal", async () => {
  tracker.register_turn({ ...ids, user_message: "prompt password=SECRETSECRET" });
  const first = tracker.wait_first_message("turn", 1);
  const second = tracker.wait_first_message("turn", 1);
  event("mcpServer/startupStatus/updated", { status: "ready" });
  event("item/created", { item: { type: "agentMessage", text: "first assistant" } });
  event("item/created", { item: { type: "agentMessage", text: "first assistant" } });
  for (const wait of [first, second, tracker.wait_first_message("turn", 1)]) {
    expect(await wait).toMatchObject([{ text: "first assistant" }, false]);
  }
  expect(status()).toMatchObject({ status: "first_message_received", completionObserved: false, finalMessage: null });
  expect(status()).not.toHaveProperty("sessionResult");
  event("item/completed", { item: { type: "agentMessage", text: "   " } });
  event("turn/completed");
  expect(status()).toMatchObject({ status: "completed", completionObserved: true, finalMessage: "first assistant",
    terminalEvidence: { trusted: true, observedAt: received_at }, sessionResult: { produced: true, source: "assistant" } });
  expect(status("turn", { message_max_chars: 1 }).sessionResult.source).toBe("assistant");
  expect(storage.get_hook_turn("turn")?.status).toBe("completed");
  expect(storage.list_hook_messages(ids)).toMatchObject([
    { role: "user", text: "prompt password=[redacted]" }, { role: "assistant", text: "first assistant" },
  ]);
});

it("does not convert unattributed progress, unbound items, previews or errors into delivery", () => {
  event("item/completed", { turnId: "alias", item: { type: "agentMessage", text: "other" } });
  expect(status().latestMessages[0].text).toBe("other");
  expect(storage.get_tracked_turn("alias")).toBeNull();
  event("item/completed", { threadId: "other", item: { type: "agentMessage", text: "foreign" } });
  event("item/completed", { item: { type: "plan", text: "foreign", turnId: "other" } });
  event("turn/plan/updated", { plan: { threadId: "another", status: "completed", text: "foreign" } });
  event("item/completed", { item: { type: "plan", status: "inProgress", text: "preview" } });
  event("item/completed", { item: { type: "userMessage", text: "prompt" } });
  event("item/agentMessage/delta", { delta: "preview", item: { type: "agentMessage", text: "preview" } });
  event("item/started", { item: { type: "agentMessage", text: "still streaming" } });
  tracker.record_thread_snapshot({ id: "thread", turns: [
    { id: "turn", status: "inProgress", items: [{ type: "agentMessage", text: "partial" }] },
  ] });
  event("item/plan/delta", { delta: "preview" });
  event("item/created", { item: { type: "commandExecution", command: "pwd" } });
  event("item/completed", { item: { type: "commandExecution", exitCode: 1, aggregatedOutput: "error" } });
  event("item/completed", { item: { type: "mcpToolCall", result: { content: [{ type: "text", text: " " }] } } });
  event("turn/completed", { turnId: undefined });
  expect(status().status).toBe("running");
  event("turn/completed");
  expect(status()).toMatchObject({ finalMessage: null, sessionResult: { produced: false, source: null } });
  expect(storage.list_hook_messages(ids)).toEqual([]);
});

it("binds explicit lifecycle IDs, preserves terminal states and rejects thread reassignment", () => {
  event("turn/started", { turnId: "live", turn: { id: "live", status: "running", startedAt: 1779667205000000000 } });
  event("turn/completed", { turnId: "live", turn: { id: "live", items: [{ type: "agentMessage", text: "done" }] } });
  expect(status().status).toBe("running");
  tracker.record_thread_snapshot({ id: "thread", turns: [{ id: "live", status: "running" }] });
  expect(status("live")).toMatchObject({ status: "completed", finalMessage: "done", startedAt: "2026-05-25T00:00:05+00:00" });
  expect(() => tracker.register_turn({ turn_id: "live", thread_id: "other" })).toThrow("another thread");
  event("turn/completed", { turn: { id: "turn", status: "completed", error: { message: "401 Unauthorized" } } });
  event("turn/completed", { turn: { id: "turn", status: "completed" } });
  expect(status()).toMatchObject({ status: "failed", lastError: "401 Unauthorized", terminalEvidence: { trusted: true } });
  expect(storage.get_hook_turn("turn")?.last_error).toBe("401 Unauthorized");
});

it.each([
  ["assistant", { type: "agentMessage", text: "done" }],
  ["plan", { type: "plan", text: "    actual plan" }],
  ["artifact", { type: "fileChange", status: "completed", changes: [{ path: "file.txt" }] }],
  ["tool", { type: "mcpToolCall", result: { content: [{ type: "text", text: "done" }] } }],
  ["tool", { type: "commandExecution", aggregatedOutput: "built", exitCode: 0 }],
  [null, { type: "agentMessage", text: " " }],
  [null, { type: "agentMessage", turnId: "other", text: "earlier turn" }],
])("retains %s evidence from snapshots, independent of preview limits", (source, item) => {
  tracker.record_thread_snapshot({ thread: { id: "thread", turns: [
    { id: "turn", status: { type: "idle" }, completedAt: 1779667205000, items: [item] },
  ] } });
  const result = status("turn", { message_max_chars: 1, progress_events: 0 });
  expect(result.sessionResult).toEqual({ source, produced: source !== null });
  expect(result).not.toHaveProperty("progressEvents");
});

it("combines and deduplicates plan deltas, keeping settled plans ahead of previews", () => {
  for (const delta of ["Part ", "Part ", "one"]) event("item/plan/delta", { itemId: "first", delta });
  expect(status().latestPlan.markdown).toBe("Part one");
  event("item/completed", { item: { type: "plan", id: "first", text: "Completed plan" } });
  event("item/plan/delta", { itemId: "preview", delta: "not yet ready" });
  event("turn/completed");
  expect(status()).toMatchObject({ latestPlan: { status: "completed", planQuality: "valid_plan", markdown: "Completed plan" },
    sessionResult: { source: "plan" } });
});

it("retains completed snapshot evidence before the turn settles", () => {
  tracker.record_thread_snapshot({ id: "thread", turns: [
    { id: "turn", status: "in_progress", items: [{ type: "commandExecution", status: "completed", aggregatedOutput: "result" }] },
  ] });
  expect(status()).not.toHaveProperty("sessionResult");
  event("turn/completed");
  expect(status().sessionResult).toEqual({ produced: true, source: "tool" });
});

it("redacts progress before storage, summarizes usage and preserves delivery with preview disabled", () => {
  event("item/agentMessage/delta", { delta: "private delta" });
  event("item/agentMessage/delta", { delta: "private delta" });
  event("item/reasoning/summaryTextDelta", { summaryIndex: 1, delta: "summary" });
  event("turn/diff/updated", { diff: "diff --git a/file b/file\n+++ b/file\n+private diff\n-private data" });
  event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 1234, inputTokens: 700 }, total: { totalTokens: 91000, outputTokens: 4 }, identity: "private" } });
  event("model/rerouted", { fromModel: "a", toModel: "b", reason: "retry" });
  event("guardianWarning", { message: "warning api_key=private" });
  event("item/commandExecution/completed", { output: "private", command: "private", exitCode: 1 });
  event("review/started", { reviewThreadId: "review" });
  const result = status();
  expect(result).toMatchObject({ progressEventCount: 8, modelReroutes: [{ fromModel: "a", toModel: "b" }],
    warnings: [{ text: "warning api_key=[redacted]" }],
    tokenUsage: { precision: "coarse", totalTokensBand: "10k-100k", inputTokensBand: "<1k", outputTokensBand: "<1k", bucketCount: 2 } });
  expect(result.progressEvents[2].metadata).toMatchObject({ addedLineCount: 1, removedLineCount: 1, fileMarkerCount: 2 });
  expect(JSON.stringify(storage.list_tracked_turn_progress_events(ids))).not.toContain("private");
  event("turn/completed");
  expect(status("turn", { progress_events: 0 }).sessionResult.source).toBe("artifact");
});

it("clears obsolete waiting indicators and does not resolve other generations", async () => {
  tracker.mark_pending_interaction("item/tool/requestUserInput", { threadId: "thread" });
  expect(status()).toMatchObject({ status: "waiting_for_user_input", lastError: "Waiting for MCP client response." });
  tracker.mark_interaction_resolved("item/tool/requestUserInput", params);
  expect(status()).toMatchObject({ status: "running", lastError: null });
  expect(visible_turn_last_error({ status: "completed", last_error: "Waiting for OpenClaw response." })).toBeNull();
  expect(await tracker.wait_first_message("turn", 0.001)).toEqual([null, true]);
  const waiter = tracker.wait_first_message("turn", 1);
  tracker.mark_active_turns_unknown({ process_generation: 2, reason: "other" });
  expect(status().status).toBe("running");
  tracker.mark_active_turns_unknown({ process_generation: 1, reason: "exit" });
  expect(await waiter).toEqual([null, false]);
  expect(status()).toMatchObject({ status: "unknown_after_app_server_exit", lastError: "exit", completionObserved: false });
});

it("does not let a stale approval change a foreign or already settled turn", () => {
  const method = "item/commandExecution/requestApproval";
  const foreign = { ...params, threadId: "other" };
  tracker.mark_pending_interaction(method, foreign);
  expect(status().status).toBe("running");
  tracker.mark_pending_interaction(method, params);
  tracker.mark_interaction_resolved(method, foreign);
  expect(status().status).toBe("waiting_for_approval");
  event("turn/completed");
  tracker.mark_pending_interaction(method, params);
  expect(status()).toMatchObject({ status: "completed", lastError: null });
});

it("keeps result and completion time stable across duplicate, late and wrong-owner events", () => {
  const peer = new TurnTracker(storage, {}, () => 2);
  peer.record_event({ method: "turn/completed", params });
  peer.record_thread_snapshot({ id: "thread", turns: [{ id: "turn", status: "failed" }] });
  peer.mark_pending_interaction("tool/requestUserInput", params);
  expect(status().status).toBe("running");
  expect(() => peer.register_turn(ids)).toThrow("another app-server generation");
  event("turn/completed", { turn: { id: "turn", items: [{ type: "agentMessage", text: "delivered" }] } });
  const settled = storage.get_tracked_turn(ids.turn_id);
  const item = { type: "agentMessage", text: "wrong" };
  const turn = { id: "turn", status: "completed", items: [item] };
  tracker.record_event({ method: "item/completed", params: { ...params, item } });
  tracker.record_event({ method: "turn/completed", params: { ...params, turn } });
  tracker.record_thread_snapshot({ id: "thread", turns: [turn] });
  tracker.mark_pending_interaction("tool/requestUserInput", params);
  expect(storage.get_tracked_turn(ids.turn_id)).toEqual(settled);
  expect(status()).toMatchObject({ finalMessage: "delivered", completedAt: received_at, latestMessages: [] });
});

it.each(["item/completed", "turn/completed"])("fills only a missing result from late %s", method => {
  event("turn/completed");
  expect(status().sessionResult.produced).toBe(false);
  const item = { type: "agentMessage", text: "late delivery" };
  const details = method === "item/completed" ? { item } : { turn: { id: "turn", items: [item] } };
  tracker.record_event({ method, params: { ...params, ...details } });
  expect(status()).toMatchObject({ finalMessage: "late delivery", completedAt: received_at, sessionResult: { produced: true } });
});

it("updates execution stage only on matching progress and preserves active ownership on unknown statuses", () => {
  const observed = () => JSON.parse(storage.get_tracked_turn("turn")!.execution_json);
  const initial = observed();
  event("item/started", { turnId: "alias", item: { type: "commandExecution" } });
  expect(observed()).toEqual(initial);
  event("item/started", { item: { type: "commandExecution", id: "render" } });
  expect(observed()).toMatchObject({ stage: "executing_tool", lastObservedAt: received_at, lastProgressAt: received_at });
  event("item/updated", { item: { type: "commandExecution", id: "render", background: true } });
  expect(observed().stage).toBe("background");
  event("turn/status/updated", { status: "unknown-future-state" });
  expect(observed()).toMatchObject({ reason: "unrecognized_turn_status", connection: "connected" });
  expect(tracker.running_turns(1)).toHaveLength(1);
  event("item/completed", { item: { type: "commandExecution", id: "render" } });
  expect(observed().stage).toBe("waiting_for_model");
  expect(observed().reason).toBeUndefined();
});
