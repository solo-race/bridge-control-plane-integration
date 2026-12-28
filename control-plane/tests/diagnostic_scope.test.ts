import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { path_key } from "../src/config.js";
import { service_fixture } from "./service_fixture.js";
import { interaction_events } from "./storage_fixture.js";

afterEach(() => vi.unstubAllEnvs());

function fixture() {
  const f = service_fixture({ execution_mode: "client" });
  const { service, config, project, root, storage } = f;
  const revoked = join(root, "previous-root");
  mkdirSync(revoked);
  config.bind_projects({ granted: project });
  const log = join(root, "diagnostics.log");
  vi.stubEnv("CODEX_CONTROL_PLANE_MCP_LOG", log);
  writeFileSync(log, "000 ERROR private-receipt global log line\n");
  const seed = (id: string, project_id: string, cwd: string, thread_id = id + "-thread") => {
    const turn_id = id + "-turn", operation_id = id + "-op", workflow_id = id + "-workflow";
    const ids = { thread_id, turn_id };
    const old = future_iso(-3600 * 48);
    const last_error = id + " failed";
    storage.upsert_tracked_turn({
      ...ids, project_id, project_path: cwd, status: "running", started_at: old, updated_at: old, last_error,
    });
    storage.create_operation({
      ...ids, operation_id, workflow_id, operation_type: "send_message", status: "running", phase: "running", project_id, cwd,
      request_json: "{}", created_at: old, updated_at: old, last_error,
    });
    storage.create_workflow({
      workflow_id, thread_id, project_id, plan_operation_id: operation_id, plan_turn_id: turn_id,
      phase: "planning", status: "running", created_at: old, updated_at: old, last_error,
    });
    storage.record_workflow_event(workflow_id, { event_type: "started", message: id + " started", created_at: old });
    storage.create_prompt_submission({
      ...ids, operation_id, workflow_id, project_id, project_path_key: path_key(cwd), prompt_submission_id: id + "-prompt",
      operation_type: "send_message", prompt_hash: id + "-hash", prompt_preview: "preview", prompt_normalized: "input",
      status: "completed", created_at: old, updated_at: old,
    });
    storage.record_tracked_turn_progress_event({
      ...ids, event_hash: id, category: "warning", event_type: "warning", created_at: old, text: id + " progress",
    });
    storage.record_app_server_event("inbound", {
      method: "turn/error", params: { threadId: thread_id, turnId: turn_id, message: id + " error", output: id + " log" },
    }, now_iso());
    storage.upsert_pending_interaction({
      ...ids, interaction_id: id + "-int", app_server_request_id: "1", status: "pending", method: "item/tool/requestUserInput",
      params_json: JSON.stringify({ questions: [{ id: "q", question: id + " question" }] }),
      created_at: old, expires_at: old, process_generation: 0,
    });
    return { ...ids, operation_id, workflow_id, project_id, cwd };
  };
  const own = seed("allowed", "granted", project);
  const foreign = seed("private-receipt", "other", revoked);
  const collect = (args: Payload = {}) => service.call("codex_collect_diagnostics", { ...args, include_logs: true });
  const audit = (args: Payload = {}) => service.call("codex_get_diagnostic_logs", { ...args, include_payload: true });
  return { ...f, revoked, seed, own, foreign, collect, audit };
}

it.each(["turn_id", "thread_id", "workflow_id", "operation_id"] as const)(
  "does not use an ungranted %s to read diagnostic evidence or persist analysis", async key => {
    const { service, storage, foreign, collect } = fixture();
    const args = { [key]: foreign[key] };
    expect(await collect(args)).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
    expect(await service.call("codex_health_summary", args)).toHaveProperty("error");
    expect(await service.call("codex_analyze_issue", { ...args, record: true })).toHaveProperty("error");
    expect(storage.all("SELECT * FROM diagnostic_runs")).toEqual([]);
  },
);

it("scopes journal, timeline, logs, pending questions, workflow summaries and active work by receipt", async () => {
  const { service, own, collect, audit } = fixture();
  const snapshot = await collect();
  expect(snapshot).toMatchObject({
    ok: true, progressJournal: { eventCount: 1, events: [{ text: "allowed progress" }] },
    pendingInteractions: [{ interactionId: "allowed-int" }], promptSubmissions: [{ promptSubmissionId: "allowed-prompt" }],
    workflowSummary: [{ workflowId: own.workflow_id }], logs: { returnedLogCount: 0, returnedEventCount: 1 },
    appServer: { activeTurns: [{ turnId: own.turn_id }], workerDerivedActiveTurns: [{ turnId: own.turn_id }] },
  });
  expect(snapshot.timeline).toContainEqual(expect.objectContaining({ source: "turn_progress", turnId: own.turn_id }));
  const health = await service.call("codex_health_summary");
  expect(health).toMatchObject({ activeWork: { activeTurnCount: 1 }, staleOperations: [{ operationId: own.operation_id }] });
  const logs = await audit();
  expect(logs).toMatchObject({
    logs: [], events: [{ payload: { params: { turnId: own.turn_id, output: "allowed log", messageSummary: { chars: 13 } } } }],
  });
  const analysis = await service.call("codex_analyze_issue", { record: true });
  expect(analysis.diagnosisRecorded).toBe(true);
  const saved = service.storage.all("SELECT * FROM diagnostic_runs");
  expect(JSON.stringify([snapshot, health, logs, analysis, saved])).not.toContain("private-receipt");
});

it("does not grant old evidence to a newer receipt on the same thread or a reused project ID", async () => {
  const { storage, seed, config, revoked, own, collect, audit } = fixture();
  const old = seed("unowned", "granted", revoked, own.thread_id);
  storage.run("UPDATE tracked_turns SET updated_at = ? WHERE turn_id = ?", [now_iso(), own.turn_id]);
  storage.record_app_server_event("inbound", {
    method: "thread/read", params: { threadId: own.thread_id, message: "unowned uncorrelated" },
  }, now_iso());
  const ids = { thread_id: own.thread_id };
  const allowed = await collect(ids);
  expect(allowed).toMatchObject({ ok: true, progressJournal: { events: [{ text: "allowed progress" }] } });
  const scoped = await audit(ids);
  expect(scoped.returnedEventCount).toBe(1);
  expect(JSON.stringify([allowed, scoped])).not.toContain("unowned");
  expect(await collect({ turn_id: old.turn_id })).toHaveProperty("error");
  config.bind_projects({});
  expect(await collect({ turn_id: own.turn_id })).toHaveProperty("error");
  expect(await audit()).toMatchObject({ logs: [], events: [] });
});

it("does not use an allowed operation as proof of access to a foreign turn or unrelated events", async () => {
  const { storage, collect, own, foreign } = fixture();
  storage.update_operation(own.operation_id, { turn_id: foreign.turn_id });
  const snapshot = await collect({ operation_id: own.operation_id });
  expect(snapshot).toMatchObject({ ok: true, progressJournal: { events: [], warnings: [] }, correlation: { trackedTurn: null } });
  expect(JSON.stringify(snapshot)).not.toMatch(/private-receipt (progress|log|failed|question)/);
});

it("limits only after filtering scoped events and keeps the full visible count", async () => {
  const { storage, collect, audit, own, foreign } = fixture();
  for (const { turn_id, thread_id } of [own, foreign]) {
    const text = turn_id + " again";
    storage.record_tracked_turn_progress_event({
      turn_id, thread_id, event_hash: text, category: "warning", event_type: "warning", created_at: now_iso(), text,
    });
    storage.record_app_server_event("inbound", { method: "warning", params: { threadId: thread_id, turnId: turn_id, text } }, now_iso());
  }
  expect(await collect({ event_limit: 1 })).toMatchObject({
    progressJournal: { eventCount: 2, returnedEventCount: 1, events: [{ text: own.turn_id + " again" }] },
    eventPointers: [{ turnId: own.turn_id }],
  });
  expect(await audit({ limit: 1 })).toMatchObject({ events: [{ turnId: own.turn_id }] });
});

it("rejects warnings from a different thread and audit payloads from a different generation", async () => {
  const { storage, own, foreign, collect, audit } = fixture();
  storage.run("UPDATE tracked_turns SET process_generation = 42 WHERE turn_id = ?", [own.turn_id]);
  storage.record_tracked_turn_progress_event({
    thread_id: foreign.thread_id, turn_id: own.turn_id, event_hash: "wrong", category: "warning", event_type: "warning",
    text: "mismatched warning", created_at: now_iso(),
  });
  for (const process_generation of [42, 43]) {
    storage.record_app_server_event("inbound", {
      method: "warning", params: { threadId: own.thread_id, turnId: own.turn_id, output: process_generation === 42 ? "our log" : "mismatched log" },
    }, now_iso(), { process_generation });
  }
  const target = { turn_id: own.turn_id };
  const snapshot = await collect(target);
  expect(snapshot.progressJournal).toMatchObject({ eventCount: 1, warnings: [{ text: "allowed progress" }] });
  const logs = await audit(target);
  expect(logs.events).toMatchObject([{ processGeneration: 42, payload: { params: { output: "our log" } } }]);
  expect(JSON.stringify([snapshot, logs])).not.toContain("mismatched");
});

it("filters candidate plans by their own turn, not the workflow's newer thread binding", async () => {
  const { storage, seed, revoked, own, collect } = fixture();
  const old = seed("old-project", "other", revoked, own.thread_id);
  storage.run("UPDATE tracked_turns SET updated_at = ? WHERE turn_id = ?", [now_iso(), own.turn_id]);
  storage.upsert_tracked_plan_item({
    turn_id: old.turn_id, thread_id: own.thread_id, item_id: "sensitive", status: "completed", sequence: 1,
    text: "<proposed_plan>Not ours.</proposed_plan>", created_at: now_iso(), updated_at: now_iso(), payload_json: "{}",
  });
  const { workflowObservation } = await collect({ workflow_id: own.workflow_id });
  expect(workflowObservation).toMatchObject({ candidatePlans: [], recoverableCandidateFound: false });
});

it("keeps active Pi operations visible only through their own durable project receipts", async () => {
  const { service, storage, own, foreign } = fixture();
  for (const row of [own, foreign]) {
    const { project_id, cwd } = row;
    const operation_id = project_id + "-pi";
    storage.create_operation({
      operation_id, project_id, cwd, turn_id: "pi:" + operation_id, thread_id: "pi:" + project_id,
      operation_type: "start_chat", status: "running", phase: "running", request_json: '{"runner":"pi_rpc"}',
      created_at: now_iso(), updated_at: now_iso(),
    });
  }
  const health = await service.call("codex_health_summary");
  const active = health.activeWork.activeTurns.map((row: Payload) => row.turnId);
  expect(active).toContain("pi:granted-pi");
  expect(active).not.toContain("pi:other-pi");
});

it("does not restore hidden events from the in-process snapshot", async () => {
  const { service, own, foreign, collect } = fixture();
  const events = [own, foreign].map(({ thread_id, turn_id }) => ({ method: "turn/started", params: { threadId: thread_id, turnId: turn_id } }));
  vi.spyOn(service.runtime, "codex_get_app_server_status").mockReturnValue({
    ok: true, started: true, activeTurns: [own, foreign], recentEvents: events, lastError: "private-receipt error",
    pendingInteractions: [{ threadId: foreign.thread_id, turnId: foreign.turn_id, text: "private-receipt question" }],
  });
  const result = await collect();
  expect(result.appServer).toMatchObject({ activeTurns: [{ turn_id: own.turn_id }], recentEvents: [events[0]], lastError: null });
  expect(JSON.stringify(result)).not.toContain("private-receipt");
});

it("rejects direct attempts to repair a revoked operation before recording or queuing changes", async () => {
  const { service, storage, foreign } = fixture();
  for (const action of ["mark_orphaned_after_exit", "reconcile_operations_with_tracked_turns", "recover_stale_operations", "interrupt_turn"]) {
    const result = await service.call("codex_repair_issue", {
      action, dry_run: false, force: true, operation_id: foreign.operation_id,
    });
    expect(result).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  }
  expect(storage.all("SELECT * FROM repair_runs")).toEqual([]);
  expect(storage.list_worker_commands()).toEqual([]);
  expect(storage.get_operation(foreign.operation_id)?.status).toBe("running");
});

it("keeps prompt and interaction maintenance inside the active grants, including during dry run", async () => {
  const { service, storage, project } = fixture();
  const old = future_iso(-3600 * 48);
  storage.create_prompt_submission({
    prompt_submission_id: "pi", project_id: "granted", project_path_key: "pi_rpc:" + path_key(project), operation_type: "start_chat",
    prompt_hash: "p", prompt_normalized: "p", prompt_preview: "p", status: "completed", created_at: old, updated_at: old,
  });
  const action = "cleanup_prompt_submissions";
  expect(await service.call("codex_repair_issue", { action, older_than_days: 1 }))
    .toMatchObject({ changed: false, result: { matchedPromptSubmissions: 2, deletedPromptSubmissions: 0 } });
  expect(await service.call("codex_repair_issue", { action, older_than_days: 1, dry_run: false }))
    .toMatchObject({ changed: true, result: { matchedPromptSubmissions: 2, deletedPromptSubmissions: 2 } });
  expect(storage.list_prompt_submissions()).toMatchObject([{ prompt_submission_id: "private-receipt-prompt" }]);
  expect(await service.call("codex_repair_issue", { action: "expire_stale_pending_interactions", dry_run: false }))
    .toMatchObject({ result: { expiredInteractions: 1 } });
  expect(storage.get_pending_interaction("allowed-int")?.status).toBe("expired");
  expect(interaction_events(storage, "allowed-int")).toMatchObject([{ event_type: "expired" }]);
  expect(storage.get_pending_interaction("private-receipt-int")?.status).toBe("pending");
  expect(JSON.stringify(storage.all("SELECT * FROM repair_runs"))).not.toContain("private-receipt");
});

it("skips foreign operations and turns during global recovery, reconciliation and orphaning", async () => {
  const { service, storage, own, foreign } = fixture();
  const repair = (action: string) => service.call("codex_repair_issue", { action, dry_run: false });
  for (const row of [own, foreign]) {
    storage.update_operation(row.operation_id, { status: "starting_turn", phase: "starting_turn" });
  }
  expect(await repair("recover_stale_operations")).toMatchObject({
    changed: true, result: { matchedOperationIds: [own.operation_id], runningOperationIds: [own.operation_id] },
  });
  expect(await repair("reconcile_operations_with_tracked_turns"))
    .toMatchObject({ result: { inspectedOperationIds: [own.operation_id] } });
  expect(await repair("mark_orphaned_after_exit"))
    .toMatchObject({ result: { markedOperationIds: [own.operation_id], markedTurnIds: [own.turn_id] } });
  expect(storage.get_operation(foreign.operation_id)?.status).toBe("starting_turn");
  expect(storage.get_tracked_turn(foreign.turn_id)?.status).toBe("running");
  expect(storage.get_prompt_submission("private-receipt-prompt")?.status).toBe("completed");
  expect(JSON.stringify(storage.all("SELECT * FROM repair_runs"))).not.toContain("private-receipt");
});

it("does not orphan another project's pending interactions when no live operation remains", async () => {
  const { service, storage } = fixture();
  storage.run("UPDATE codex_operations SET status = 'completed'");
  storage.run("UPDATE tracked_turns SET status = 'completed'");
  const result = await service.call("codex_repair_issue", { action: "mark_orphaned_after_exit", dry_run: false });
  expect(result).toMatchObject({ changed: true, result: { orphanedInteractions: 1 } });
  expect(storage.get_pending_interaction("allowed-int")?.status).toBe("orphaned_after_app_server_exit");
  expect(storage.get_pending_interaction("private-receipt-int")?.status).toBe("pending");
});

it("does not expose foreign plan candidates through workflow repairs", async () => {
  const { service, storage, seed, revoked, own } = fixture();
  const old = seed("private-plan", "other", revoked, own.thread_id);
  storage.run("UPDATE tracked_turns SET updated_at = ? WHERE turn_id = ?", [now_iso(), own.turn_id]);
  storage.upsert_tracked_plan_item({
    turn_id: old.turn_id, thread_id: own.thread_id, item_id: "sensitive", status: "completed", sequence: 1,
    text: "<proposed_plan>Not ours.</proposed_plan>", created_at: now_iso(), updated_at: now_iso(), payload_json: "{}",
  });
  const result = await service.call("codex_repair_issue", {
    action: "reconcile_workflow_from_thread", dry_run: false, workflow_id: own.workflow_id,
  });
  expect(result).toMatchObject({ ok: true, result: { candidatePlans: [], workflowObservation: { candidatePlans: [] } } });
  expect(JSON.stringify(storage.all("SELECT * FROM repair_runs"))).not.toContain("private-plan");
});
