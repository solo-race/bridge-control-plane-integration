import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { command_label, observed_action, test_command } from "../src/execution_evidence.js";
import { record_payload } from "../src/hook_installer.js";
import { McpStorage } from "../src/storage.js";
import { TurnTracker } from "../src/turn_tracker.js";
import { CentralWorker } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";

function recovery() {
  const fixture = service_fixture({ execution_mode: "client" });
  const { service, project, project_id, config, storage } = fixture;
  const tracker = new TurnTracker(storage, { hook_history_enabled: false });
  const thread_id = "thread";
  function seed(turn_id: string, fields: Payload = {}) {
    const now = now_iso();
    storage.create_operation({
      operation_id: turn_id, client_request_id: "request:" + turn_id,
      operation_type: "send_message", status: "running", phase: "running", project_id,
      chat_id: thread_id, thread_id, turn_id, cwd: project, request_json: JSON.stringify({ message: "work" }),
      created_at: now, updated_at: now, ...fields,
    });
  }
  function status(operation_id: string, options: Payload = {}) {
    if (!storage.get_operation(operation_id)) seed(operation_id);
    return service.operations.codex_get_operation_status({
      operation_id, last_messages: 1, message_max_chars: 500, progress_events: 0, ...options,
    });
  }
  function kb(turn_id: string, text: string, status = "completed", thread = thread_id) {
    const dir = join(config.kb_history_projects_root, "Project", "threads", thread);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, turn_id + ".json");
    const end = "2026-05-25T00:00:10Z";
    writeFileSync(file, JSON.stringify({
      record_type: "turn", ids: { thread_id: thread, turn_id }, status,
      project: { name: "Project", key: "Project", cwd: project },
      timestamps: { created_at_utc: "2026-05-25T00:00:00Z", updated_at_utc: end, completed_at_utc: status === "completed" ? end : null },
      messages: [
        { sequence: 1, role: "user", text: "prompt" },
        { sequence: 2, role: "assistant", text },
        { sequence: 3, role: "assistant", text: " " },
      ],
    }));
    return file;
  }
  function hook(turn_id: string, text: string, error?: string, thread = thread_id) {
    record_payload({
      hook_event_name: "Stop", thread_id: thread, turn_id, cwd: project, last_assistant_message: text, error,
    }, { state_db: config.state_db_path });
  }
  function complete(turn_id: string, text?: string) {
    tracker.record_event({ method: "turn/completed", params: { threadId: thread_id, turn: {
      id: turn_id, items: text === undefined ? [] : [{ type: "agentMessage", text }],
    } } });
  }
  return { ...fixture, thread_id, tracker, status, seed, kb, hook, complete };
}

it("never promotes a fresh operation row or a healthy worker into a turn observation", () => {
  const { storage, status, tracker, thread_id } = recovery();
  const turn_id = "silent";
  tracker.register_turn({ thread_id, turn_id, process_generation: 42 });
  const observation = status(turn_id).executionObservation;
  expect(observation).toMatchObject({ state: "current", currentStatus: "running", stage: "waiting_for_model" });
  const old = future_iso(-720);
  storage.run("UPDATE tracked_turns SET execution_json = ? WHERE turn_id = ?", [
    JSON.stringify({ lastObservedAt: old, lastProgressAt: old, stage: "executing_tool" }), turn_id,
  ]);
  storage.update_operation(turn_id, { updated_at: now_iso(), last_heartbeat_at: now_iso() });
  expect(status(turn_id)).toMatchObject({
    status: "running", phase: "recovery_pending", source: "storage", pollRecommended: true,
    nextRecommendedAction: "inspect_diagnostics", reconciliationState: { trustedTerminal: false },
    executionObservation: {
      state: "unknown", currentStatus: null, recordedStatus: "running", stage: "executing_tool",
      reason: "observation_stale", lastObservedAt: old, lastProgressAt: old, process: { state: "unknown" },
    },
  });
  expect(status(turn_id).recommendedPollAfterSeconds).toBeGreaterThan(0);
  expect(storage.get_operation(turn_id)?.completed_at).toBeNull();
});

it("does not mistake a persisted process loss timestamp for business completion", () => {
  const { tracker, status, thread_id, hook } = recovery();
  const turn_id = "exited";
  tracker.register_turn({ thread_id, turn_id, process_generation: 42 });
  tracker.mark_active_turns_unknown({ process_generation: 42, reason: "exit" });
  for (let i = 0; i < 2; i++) expect(status(turn_id)).toMatchObject({
    status: "unknown_after_app_server_exit", executionObservation: { state: "unknown", currentStatus: null },
    reconciliationState: { trustedTerminal: false }, turnStatus: { completionObserved: false },
  });
  hook(turn_id, "exact terminal evidence");
  expect(status(turn_id)).toMatchObject({ status: "completed", reconciliationState: { trustedTerminal: true },
    finalReport: { text: "exact terminal evidence" } });
});

it("gives fresh owner activity the same precedence over history on a passive client", () => {
  const { tracker, status, seed, thread_id, hook, storage } = recovery();
  const turn_id = "observed";
  tracker.register_turn({ thread_id, turn_id, process_generation: 42 });
  seed(turn_id, { app_server_generation: 42 });
  hook(turn_id, "history result");
  expect(status(turn_id)).toMatchObject({ status: "running", source: "storage",
    executionObservation: { state: "current" }, reconciliationState: { trustedTerminal: false } });
  expect(storage.get_tracked_turn(turn_id)?.completed_at).toBeNull();
  storage.run("UPDATE tracked_turns SET execution_json = json_set(execution_json, '$.lastObservedAt', ?)", [future_iso(-720)]);
  expect(status(turn_id)).toMatchObject({ status: "completed", finalReport: { text: "history result" } });
});

it("does not overwrite a concurrent interruption while reading a historical completion", () => {
  const { tracker, status, seed, thread_id, kb, storage, service } = recovery();
  const turn_id = "race";
  seed(turn_id);
  tracker.register_turn({ thread_id, turn_id });
  kb(turn_id, "outdated result");
  const files = service.catalog.kb_history;
  const read = files.parse_thread_dir.bind(files);
  vi.spyOn(files, "parse_thread_dir").mockImplementationOnce((...args) => {
    const snapshot = read(...args);
    const owner = new McpStorage(storage.path);
    try {
      new TurnTracker(owner, { hook_history_enabled: false }).record_event({
        method: "turn/interrupted", params: { threadId: thread_id, turnId: turn_id },
      });
    } finally { owner.close(); }
    return snapshot;
  });
  expect(status(turn_id).status).not.toBe("completed");
  expect(storage.get_tracked_turn(turn_id)?.status).toBe("interrupted");
  expect(status(turn_id)).toMatchObject({ status: "interrupted", reconciliationState: { trustedTerminal: true } });
  expect(storage.get_operation(turn_id)?.final_report_json).toBeNull();
});

it("cannot use a different generation's terminal receipt to free a writer or publish its report", () => {
  const { tracker, complete, service, status, seed, thread_id, storage, project_id } = recovery();
  const turn_id = "reused";
  seed(turn_id, { app_server_generation: 5 });
  service.operations.ensure_operation_scheduling(storage.get_operation(turn_id)!);
  storage.update_operation_scheduling(turn_id, { queue_status: "running", queued_reason: null, updated_at: now_iso() });
  tracker.register_turn({ thread_id, turn_id, process_generation: 6 });
  complete(turn_id, "foreign result");
  const result = status(turn_id);
  expect(result).toMatchObject({ status: "running", phase: "recovery_pending", slotState: { claimed: true },
    turnStatus: null, reconciliationState: { trustedTerminal: false } });
  expect(JSON.stringify(result)).not.toContain("foreign result");
  const worker = new CentralWorker(service);
  worker.cleanup_terminal_locks();
  expect(worker.active_operations()).toHaveLength(1);
  expect(storage.list_resource_locks({ operation_id: turn_id })).toHaveLength(1);
  // A delayed status poll must not re-acquire a lock after settlement.
  storage.update_operation(turn_id, { status: "interrupted" });
  worker.cleanup_terminal_locks();
  storage.ensure_thread_active_lock_for_operation(turn_id, {
    thread_id, project_id, worker_id: "owner", created_at: now_iso(), expires_at: future_iso(60),
  });
  expect(storage.list_resource_locks({ operation_id: turn_id })).toEqual([]);
});

it.each(["backfill_resource_lock_thread", "ensure_thread_active_lock_for_operation"] as const)(
  "only tolerates SQLite contention when polling %s", method => {
    const { service, storage, seed, status } = recovery();
    seed("busy");
    service.operations.ensure_operation_scheduling(storage.get_operation("busy")!);
    vi.spyOn(storage, method)
      .mockImplementationOnce(() => { throw Object.assign(new Error("locked"), { errcode: 5 }); })
      .mockImplementationOnce(() => { throw new Error("invalid update"); });
    expect(status("busy").status).toBe("running");
    expect(() => status("busy")).toThrow("invalid update");
  },
);

it("corrects a premature completion, invalidates the report and releases locks only on trusted evidence", () => {
  const { storage, tracker, thread_id, project_id, seed, kb, status } = recovery();
  const operation_id = "corrected", now = now_iso();
  seed(operation_id, { status: "completed", phase: "completed", completed_at: now, latest_report_hash: "stale",
    final_report_json: JSON.stringify({ text: "stale" }) });
  tracker.register_turn({ turn_id: operation_id, thread_id });
  storage.upsert_operation_scheduling({
    operation_id, priority: "normal", estimated_cost_class: "normal", resource_keys: [], queue_status: "running",
    agent_id: null, queued_reason: null, created_at: now, updated_at: now,
  });
  storage.replace_resource_locks_for_operation({
    operation_id, locks: [{ lock_key: "thread:thread:active-turn", worker_id: "worker", thread_id, project_id, created_at: now, expires_at: future_iso(300) }],
  });
  const active = status(operation_id);
  expect(active).toMatchObject({ status: "running", reconciliationState: { statusCorrected: true, trustedTerminal: false } });
  expect(active.finalReport).toBeUndefined();
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "running", completed_at: null, final_report_json: null, latest_report_hash: null });
  expect(storage.list_resource_locks({ operation_id })).toHaveLength(1);
  kb(operation_id, "Recovered final report");
  expect(status(operation_id)).toMatchObject({
    status: "completed", turnStatus: { terminalEvidence: { source: "transcript_terminal", recovered: true } },
    finalReport: { text: "Recovered final report" }, slotState: { claimed: false }, queueState: { queueStatus: "completed" },
  });
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  expect(storage.get_operation_scheduling(operation_id)?.queue_status).toBe("completed");
});

it("reports live and persisted delivery identically without treating partial or blank text as a result", async () => {
  const { service, thread_id, status } = recovery();
  const client = await service.app();
  for (const [turn_id, item, source, action] of [
    ["text", { type: "agentMessage", text: '{"status":"failed","summary":"not a contract"}' }, "assistant", "read_final_report"],
    ["tool", { type: "commandExecution", exitCode: 0, aggregatedOutput: "do not expose" }, "tool", "inspect_session_result"],
    ["plan", { type: "plan", text: " ".repeat(502) + "actual plan" }, "plan", "read_plan_artifact"],
    ["artifact", { type: "fileChange", changes: [{ path: "file.txt" }] }, "artifact", "inspect_session_result"],
    ["blank", { type: "agentMessage", text: " ".repeat(501) }, null, "inspect_diagnostics"],
    ["prompt", { type: "userMessage", text: "user text" }, null, "inspect_diagnostics"],
  ] as const) {
    const ids = { threadId: thread_id, turnId: turn_id };
    client.tracker.register_turn({ thread_id, turn_id });
    client.tracker.record_event({ method: "item/completed", params: { ...ids, item } });
    const active = status(turn_id);
    expect(active.status).toBe("running");
    expect(active).not.toHaveProperty("sessionResult");
    client.tracker.record_event({ method: "turn/completed", params: ids });
    const live = status(turn_id);
    service.app_server = null;
    let persisted: Payload;
    try { persisted = status(turn_id); } finally { service.app_server = client; }
    for (const result of [live, persisted]) {
      expect(result).toMatchObject({
        status: source ? "completed" : "failed", sessionResult: { produced: !!source, source },
        lastError: source ? null : "no_session_result", pollRecommended: false, nextRecommendedAction: action,
      });
      if (source !== "assistant") expect(result).not.toHaveProperty("finalReport");
      expect(JSON.stringify(result)).not.toContain("do not expose");
    }
  }
});

it("never promotes stale, foreign, blank, malformed or partly written history to a report", () => {
  const { tracker, thread_id, status, kb, hook, service } = recovery();
  kb("old", "other turn");
  kb("foreign", "other thread", "completed", "another");
  kb("empty", "   ");
  hook("another", "other hook", undefined, "different");
  expect(status("foreign").status).toBe("running");
  expect(status("another").status).toBe("running");
  expect(status("empty")).toMatchObject({ status: "failed", lastError: "no_session_result" });
  expect(status("empty")).not.toHaveProperty("finalReport");
  tracker.register_turn({ turn_id: "current", thread_id });
  const file = kb("current", "完成");
  const complete = readFileSync(file);
  writeFileSync(file, complete.subarray(0, complete.indexOf("完") + 1));
  expect(status("current").status).toBe("running");
  expect(status("current")).not.toHaveProperty("sessionResult");
  expect(() => service.operations.codex_get_turn_status({ thread_id: "wrong", turn_id: "current" }))
    .toThrow(/not found/);
  writeFileSync(file, complete);
  expect(status("current")).toMatchObject({ status: "completed", finalReport: { text: "完成" } });
});

it("prefers an observed failure to a generic completion, including secondary history and cached reports", () => {
  const { status, kb, hook, storage, complete } = recovery();
  complete("empty");
  expect(status("empty").lastError).toBe("no_session_result");
  kb("empty", "partial", "failed");
  complete("interrupted", "looks complete");
  expect(status("interrupted").finalReport.text).toBe("looks complete");
  kb("interrupted", "partial", "interrupted");
  hook("both", "looks complete");
  kb("both", "partial", "aborted");
  hook("error", "partial", "runtime failed");
  for (const [turn_id, expected] of [["empty", "failed"], ["interrupted", "interrupted"], ["both", "aborted"], ["error", "failed"]]) {
    for (const result of [status(turn_id), status(turn_id)]) {
      expect(result).toMatchObject({ status: expected, turnStatus: { status: expected }, sessionResult: { produced: true } });
      expect(result.lastError).not.toBe("no_session_result");
      expect(result).not.toHaveProperty("finalReport");
      expect(storage.get_operation(turn_id)).toMatchObject({ latest_report_hash: null, final_report_json: null });
    }
  }
});

it("defers hook failures while live work continues and preserves explicit errors after late success", async () => {
  const { service, status, hook, seed, thread_id } = recovery();
  const { tracker } = await service.app();
  tracker.register_turn({ turn_id: "live", thread_id });
  hook("live", "partial", "runtime failed");
  const active = status("live");
  expect(active.status).toBe("running");
  expect(active).not.toHaveProperty("sessionResult");
  tracker.record_event({ method: "turn/completed", params: { threadId: thread_id, turnId: "live" } });
  expect(status("live")).toMatchObject({ status: "failed", lastError: "runtime failed", sessionResult: { produced: true } });
  for (const failure of ["failed", "interrupted", "aborted", "cancelled", "canceled"]) {
    seed(failure, { status: failure, phase: failure, last_error: "runtime stopped", completed_at: now_iso() });
    tracker.record_event({ method: "turn/completed", params: { threadId: thread_id,
      turn: { id: failure, items: [{ type: "agentMessage", text: "late success" }] } } });
    const result = status(failure);
    expect(result).toMatchObject({ status: failure, lastError: "runtime stopped", pollRecommended: false });
    expect(result).not.toHaveProperty("finalReport");
  }
});

it("combines same-attempt outputs with terminal records only after interactions are resolved", () => {
  const { thread_id, tracker, kb, status, storage, complete } = recovery();
  const ids = { threadId: thread_id, turnId: "combined" };
  tracker.record_event({ method: "item/completed", params: { ...ids, item: { type: "agentMessage", text: "answer" } } });
  kb("combined", "");
  tracker.mark_pending_interaction("item/tool/requestUserInput", ids);
  expect(status("combined").status).toBe("waiting_for_user_input");
  expect(status("combined")).not.toHaveProperty("sessionResult");
  tracker.mark_interaction_resolved(ids);
  for (const result of [status("combined"), status("combined")]) {
    expect(result).toMatchObject({ status: "completed", sessionResult: { source: "assistant" }, finalReport: { text: "answer" } });
  }
  complete("late");
  expect(status("late").lastError).toBe("no_session_result");
  kb("late", "delivered");
  expect(status("late")).toMatchObject({ status: "completed", lastError: null, finalReport: { text: "delivered" } });
  expect(storage.get_tracked_turn("late")?.final_message).toBe("delivered");
});

it("does not let malformed structured reports invalidate delivered text", () => {
  const { complete, status } = recovery();
  for (const [turn, text] of Object.entries({
    overflow: '{"value":1e400}', surrogate: String.raw`{"text":"\ud800"}`,
    number: '{"number":' + "9".repeat(5000) + "}", deep: '{"nested":' + "[".repeat(600) + "1" + "]".repeat(600) + "}",
  })) {
    complete(turn, text);
    expect(status(turn).status).toBe("completed");
    expect(status(turn, { message_max_chars: 8000 })).toMatchObject({
      status: "completed", finalReport: { text, structured: null },
    });
  }
});

it("never stores a truncated or cross-attempt report, or leaks its structured tail in small previews", () => {
  const { tracker, storage, status, kb, complete, thread_id } = recovery();
  const structured = { summary: "x".repeat(900) + "private tail" }, text = JSON.stringify(structured);
  complete("tracked", text);
  tracker.register_turn({ turn_id: "recovered", thread_id });
  kb("recovered", text);
  kb("history", text);
  for (const turn of ["tracked", "recovered", "history"]) {
    const preview = status(turn);
    expect(preview).toMatchObject({ status: "completed", finalReport: { truncated: true, originalChars: text.length } });
    expect(JSON.stringify(preview)).not.toContain("private tail");
    expect(JSON.parse(storage.get_operation(turn)!.final_report_json).text).toBe(text);
    if (turn !== "history") expect(storage.get_tracked_turn(turn)!.final_message).toBe(text);
    const full = status(turn, { message_max_chars: 2000 });
    expect(full).toMatchObject({ latestReportHash: preview.latestReportHash, finalReport: { text, structured } });
    expect(full.latestReportHash).toBeTruthy();
  }
});

it("persists bounded, attributed tool outcomes without trusting prose or returning arguments", () => {
  const { tracker, status, thread_id, storage } = recovery();
  const turn_id = "tested";
  tracker.register_turn({ thread_id, turn_id });
  const ids = { threadId: thread_id, turnId: turn_id };
  const item = { id: "run 1", type: "commandExecution", command: "/bin/bash -lc 'corepack pnpm --dir bridge test private-arg'",
    exitCode: 1, durationMs: 345, aggregatedOutput: "private-output" };
  tracker.record_event({ method: "item/completed", params: { ...ids, item } });
  tracker.record_event({ method: "item/completed", params: { threadId: thread_id, item: { ...item, id: "unbound" } } });
  expect(status(turn_id)).not.toHaveProperty("executionEvidence");
  tracker.record_event({ method: "turn/completed", params: { ...ids, turn: { id: turn_id, items: [
    item, { ...item, id: "conditional", command: "pytest || true", exitCode: 0 },
    { ...item, id: "run 2", command: "uv run pytest", exitCode: 0 },
    { ...item, id: "run 3", command: "git diff -- private-arg", exitCode: 0 },
    { ...item, id: "foreign", turnId: "other" },
    { type: "agentMessage", text: "All tests passed" },
  ] } } });
  for (const read of [status(turn_id), status(turn_id)]) {
    expect(read).toMatchObject({ status: "completed", executionEvidence: { truncated: false, actions: [
      { kind: "command", outcome: "failed", test: "corepack pnpm test", exitCode: 1, durationMs: 345 },
      { kind: "command", outcome: "succeeded", test: null },
      { kind: "command", outcome: "succeeded", test: "uv run pytest", exitCode: 0 },
      { kind: "command", outcome: "succeeded", command: "git diff", test: null, exitCode: 0 },
    ] } });
    expect(JSON.stringify(read.executionEvidence)).not.toMatch(/private-|run 1|key/);
  }
  expect(storage.get_tracked_turn(turn_id)?.execution_json).not.toMatch(/private-|run 1/);
});

it("does not count test discovery, help, shell expressions or canceled commands as passing tests", () => {
  for (const raw of ["pytest --version", "pytest --collect-only", "vitest list", "jest --listTests",
    "npm test -- --help", "node --test --help", "cargo test --no-run", "pnpm test || true", "go test; true"]) {
    expect(test_command(raw)).toBeNull();
  }
  expect(test_command('/bin/sh -c "python3 -m pytest tests/"')).toBe("python3 -m pytest");
  expect(observed_action({ type: "commandExecution", command: "npm test", status: "canceled", exitCode: 0 }))
    .toMatchObject({ test: "npm test", outcome: "failed" });
  expect(command_label("corepack pnpm --dir private-dir run typecheck")).toBe("corepack pnpm run typecheck");
  expect(command_label("git diff-custom")).toBeNull();
});

it.each([
  [0, "passed"], [1, "failed"], [null, "unknown"]
] as const)("retains test exit %s after it falls outside the bounded action window", (exitCode, verdict) => {
  const { tracker, status, thread_id } = recovery();
  tracker.record_thread_snapshot({ id: thread_id, turns: [{ id: "snapshot", status: "completed", items: [
    { type: "commandExecution", id: "early", command: "npm test", exitCode, status: "completed" },
    ...Array.from({ length: 120 }, (_, i) => ({ type: "fileChange", id: String(i), status: "completed" })),
    { type: "commandExecution", id: "late", command: "npm test", exitCode: 0, status: "completed" },
    { type: "agentMessage", text: "done" },
  ] }] });
  expect(status("snapshot").executionEvidence).toMatchObject({ truncated: true, earlierTests: verdict });
  expect(status("snapshot").executionEvidence.actions).toHaveLength(64);
});

it("joins complementary action receipts and retains a failing exit across duplicate snapshots", () => {
  const { tracker, status, thread_id } = recovery();
  const turn_id = "duplicate";
  tracker.register_turn({ thread_id, turn_id });
  const ids = { threadId: thread_id, turnId: turn_id };
  const item = { type: "commandExecution", id: "same", command: "go test ./..." };
  tracker.record_event({ method: "item/completed", params: { ...ids, item } });
  tracker.record_event({ method: "turn/completed", params: { ...ids, turn: { id: turn_id, items: [
    { ...item, command: undefined, exitCode: 2 }, { ...item, exitCode: 0 }
  ] } } });
  expect(status(turn_id).executionEvidence.actions).toMatchObject([
    { kind: "command", test: "go test", exitCode: 2, outcome: "failed" }
  ]);
});

it("joins command labels on attributed starts with exits on separate completion events", () => {
  const { tracker, status, thread_id } = recovery();
  const turn_id = "split-exit";
  tracker.register_turn({ thread_id, turn_id });
  const ids = { threadId: thread_id, turnId: turn_id };
  const start = { type: "commandExecution", command: "npm test private-arg", id: "first" };
  tracker.record_event({ method: "item/started", params: { ...ids, item: start } });
  tracker.record_event({ method: "item/commandExecution/completed", params: { ...ids, itemId: "first", exitCode: 1 } });
  tracker.record_event({ method: "item/commandExecution/started", params: {
    ...ids, itemId: "second", command: "pytest private-path",
  } });
  tracker.record_event({ method: "item/completed", params: { ...ids,
    item: { type: "commandExecution", id: "second", exitCode: 0 },
  } });
  tracker.record_event({ method: "item/started", params: { threadId: thread_id, item: { ...start, id: "unbound" } } });
  tracker.record_event({ method: "item/started", params: { ...ids, item: { ...start, id: "unfinished", exitCode: 0 } } });
  tracker.record_event({ method: "turn/interrupted", params: ids });
  const evidence = status(turn_id).executionEvidence;
  expect(evidence.actions).toMatchObject([
    { test: "npm test", exitCode: 1, outcome: "failed" },
    { test: "pytest", exitCode: 0, outcome: "succeeded" },
    { test: "npm test", exitCode: null, outcome: "unknown" },
  ]);
  expect(JSON.stringify(evidence)).not.toMatch(/private-|unbound|unfinished/);
});
