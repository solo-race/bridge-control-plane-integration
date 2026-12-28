import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { install_hooks } from "../src/hook_installer.js";
import { COMPATIBILITY_TOOLS, STABLE_TOOLS, tool_surface_hash } from "../src/tool_schemas.js";
import { TurnTracker } from "../src/turn_tracker.js";
import { service_fixture } from "./service_fixture.js";

const old = future_iso(-7200);
const ids = { turn_id: "turn", thread_id: "thread" };
const eventIds = { turnId: "turn", threadId: "thread" };

afterEach(() => { vi.unstubAllEnvs(); });

function fixture(mode: "inline" | "client" = "inline", hook_history_enabled = false) {
  const f = service_fixture({ execution_mode: mode, hook_history_enabled });
  const { service, storage, root, project, project_id } = f;
  const log = join(root, "server.log");
  vi.stubEnv("CODEX_CONTROL_PLANE_MCP_LOG", log);
  const register = (fields: Payload = {}) => storage.upsert_tracked_turn({
    ...ids, chat_id: ids.thread_id, project_id, project_path: project, status: "running",
    started_at: old, updated_at: old, source: "app_server", ...fields,
  });
  const seed = (fields: Payload = {}) => storage.create_operation({
    ...ids, operation_id: "op", client_request_id: "client", operation_type: "start_chat", status: "starting_turn",
    phase: "starting_turn", project_id, chat_id: ids.thread_id, cwd: project, title: "health",
    request_json: JSON.stringify({ message: "sensitive input" }), created_at: old, updated_at: old, ...fields,
  });
  return { ...f, log, register, seed, diagnostics: service.diagnostics };
}

it("announces the exact startup contract without collecting runtime capabilities or starting a server", async () => {
  const { service } = fixture();
  const health = await service.call("codex_health_summary");
  expect(health).toMatchObject({
    ok: true, runtimeCapabilities: { status: "not_collected" }, configHints: { startAppServerForReadTools: false },
    version: {
      serverName: "codex-control-plane-mcp", contractVersion: "1", toolSurfaceHash: tool_surface_hash(),
      generatedAt: health.generatedAt, guideHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      guideVersion: "codex-mcp-agent-guide/v1", recommendedStartupFlow: "startup",
      recommendedStartupTool: "codex_health_summary", recommendedPrimaryWriteTool: "codex_submit_task",
      stableToolCount: STABLE_TOOLS.size, compatibilityToolCount: COMPATIBILITY_TOOLS.size,
      stableTools: [...STABLE_TOOLS].sort(), compatibilityTools: [...COMPATIBILITY_TOOLS].sort(),
    },
  });
  expect(service.app_server).toBeNull();
});

it.each(["diagnose_only", "interrupt"])("reports stalls without interrupting or including blocked approvals in %s mode", mode => {
  const { diagnostics, register, storage, service } = fixture();
  service.config.stalled_turn_action = mode;
  register();
  register({ turn_id: "other", thread_id: "other" });
  storage.upsert_pending_interaction({
    ...ids, interaction_id: "int", app_server_request_id: "1", method: "item/commandExecution/requestApproval",
    status: "pending", params_json: "{}", created_at: old, expires_at: future_iso(15), process_generation: 1,
  });
  expect(diagnostics.codex_health_summary({})).toMatchObject({
    configHints: { stalledTurnAction: mode },
    stallSupervisor: {
      mode, timeoutSeconds: 900, automaticInterruptEnabled: false, stalledTurnCount: 1,
      stalledTurns: [{ turnId: "other" }], nextRecommendedAction: "inspect_diagnostics",
    },
    nextRecommendedAction: "answer_pending_interaction", activeWork: { pendingInteractionCount: 1, activeTurnCount: 2 },
  });
  expect(storage.get_running_tracked_turns()).toHaveLength(2);
  expect(service.app_server).toBeNull();
});

it("uses the owning turn observation, not an old progress clock or a worker heartbeat, for quiet work", async () => {
  const { service, storage, diagnostics, seed, register } = fixture("client");
  const at = now_iso();
  seed({ status: "running", phase: "running", app_server_generation: 12 });
  register({ process_generation: 12, execution_json: JSON.stringify({
    lastObservedAt: at, lastProgressAt: old, method: "thread/read", stage: "executing_tool",
    process: { state: "running" }, connection: "connected",
  }) });
  const args = { operation_id: "op" };
  const health = diagnostics.codex_health_summary(args);
  expect(health).toMatchObject({
    appServer: { runningMeaning: "worker_heartbeat", pidMeaning: "worker" },
    historicalDebt: { staleOperationCount: 0 }, stallSupervisor: { stalledTurnCount: 0 },
    activeWork: { activeTurns: [{ executionObservation: {
      state: "current", stage: "executing_tool", lastProgressAt: old, lastObservedAt: at,
    } }] },
  });
  const status = service.operations.codex_get_operation_status(args);
  expect(status.agentGuidance).toBeUndefined();
  expect(diagnostics.codex_collect_diagnostics(args).operationSummary.executionObservation).toEqual(status.executionObservation);
  const repair = { ...args, action: "mark_orphaned_after_exit", dry_run: false };
  await expect(diagnostics.codex_repair_issue({ ...repair, force: true })).rejects.toThrow("current runtime evidence");
  storage.run("UPDATE tracked_turns SET execution_json = json_set(execution_json, '$.lastObservedAt', ?)", [old]);
  expect(service.operations.codex_get_operation_status(args)).toMatchObject({
    phase: "recovery_pending", agentGuidance: {
      reason: expect.stringContaining("not a current observation"), loopGuard: { action: "collect_diagnostics" },
    },
  });
  await expect(diagnostics.codex_repair_issue(repair)).rejects.toThrow("exit is unverified");
  expect(storage.get_operation("op")?.status).toBe("running");
});

it("separates historical debt from worker activity, but flags and correlates it in scoped diagnostics", () => {
  const { service, storage, project_id, root, register, seed, diagnostics } = fixture("client");
  register({ status: "ready" });
  seed();
  storage.create_prompt_submission({
    ...ids, prompt_submission_id: "ps", project_id, project_path_key: "project", operation_type: "start_chat",
    prompt_hash: "hash-health", prompt_normalized: "sensitive input", prompt_preview: "sensitive preview",
    operation_id: "op", chat_id: ids.thread_id, status: "starting_turn", created_at: old, updated_at: old,
  });
  const args = { operation_id: "op" };
  expect(diagnostics.codex_health_summary({})).toMatchObject({
    activeWork: { activeTurnCount: 0, staleActiveRecordsExcluded: 1 }, pollRecommended: false,
    historicalDebt: { staleOperationCount: 1, blocksReadiness: false },
  });
  expect(diagnostics.codex_health_summary({ ...args, stale_after_minutes: 1 })).toMatchObject({
    nextRecommendedAction: "recover_stale_operations", staleOperations: [{ operationId: "op" }],
    historicalDebt: { blocksReadiness: true }, pollRecommended: true,
  });
  const snapshot = diagnostics.codex_collect_diagnostics(args);
  expect(snapshot).toMatchObject({
    filters: { operationId: "op", ...eventIds }, diagnosisConfidence: "high", operationSummary: { operationId: "op" },
    correlation: { operation: { operationId: "op" }, trackedTurn: eventIds, promptSubmissions: [{ promptHash: "hash-health" }] },
  });
  expect(snapshot.timeline.map((row: Payload) => row.source)).toEqual(["operation", "operation", "tracked_turn", "prompt_submission"]);
  expect(diagnostics.codex_collect_diagnostics({ ...args, timeline_limit: 2 }).timeline).toHaveLength(2);
  expect(diagnostics.codex_collect_diagnostics({ ...args, include_timeline: false }).timeline).toEqual([]);
  const serialized = JSON.stringify(snapshot);
  expect(serialized).not.toContain(root);
  expect(serialized).not.toContain("sensitive");
  expect(serialized).toContain("[redacted-path:");
  expect(service.app_server).toBeNull();
});

it("keeps warnings in the timeline, applies log, generation and age filters, and never exposes raw events by default", async () => {
  const { storage, log, service } = fixture();
  const tracker = new TurnTracker(storage, { hook_history_enabled: false });
  tracker.register_turn(ids);
  tracker.record_event({ method: "warning", params: { ...eventIds, message: "warning token=hidden-value" } });
  const payload = { method: "turn/error", params: {
    ...eventIds, message: "api_key=hidden-value timeout", output: "audit-only output", password: "hidden-value",
  } };
  storage.record_app_server_event("inbound", payload, now_iso(), { process_generation: 2 });
  storage.record_app_server_event("inbound", payload, now_iso(), { process_generation: 3 });
  storage.record_app_server_event("inbound", payload, future_iso(-3600), { process_generation: 2 });
  writeFileSync(log + ".1", "000 ERROR api_key=hidden-value stdout closed\n");
  writeFileSync(log, "001 INFO note\n002 ERROR token=hidden-value timeout\n");
  const scope = { ...ids, since_minutes: 30 };
  const snapshot = await service.call("codex_collect_diagnostics", { ...scope, include_logs: true });
  expect(snapshot).toMatchObject({
    progressJournal: { eventCount: 1, warnings: [expect.anything()] },
    logs: { returnedLogCount: 3, returnedEventCount: 2 }, overallStatus: "degraded",
  });
  expect(snapshot.timeline).toContainEqual(expect.objectContaining({ source: "turn_progress", event: "warning" }));
  expect(snapshot.eventPointers.every((event: Payload) => event.payload === null)).toBe(true);
  const audit = await service.call("codex_get_diagnostic_logs", {
    ...scope, include_payload: true, process_generation: 2, severity: "error", limit: 1,
  });
  expect(audit).toMatchObject({
    redacted: true, returnedLogCount: 1, logs: [{ message: expect.stringContaining("002 ERROR") }],
    returnedEventCount: 1, events: [{ processGeneration: 2, payload: { params: { output: "audit-only output" } } }],
  });
  expect(JSON.stringify(snapshot)).not.toContain("audit-only output");
  expect(JSON.stringify([snapshot, audit])).not.toContain("hidden-value");
  const restricted = await service.call("codex_get_diagnostic_logs", { ...scope, source: "app_server_events", include_payload: "false" });
  expect(restricted).toMatchObject({ logs: [], events: [{ payload: null }, { payload: null }] });
});

it("turns raw command output into compact references and persists analysis only on request", () => {
  const { diagnostics, storage, project } = fixture();
  storage.record_app_server_event("inbound", {
    method: "item/commandExecution/completed",
    params: { ...eventIds, status: "completed", output: "sensitive directory listing", message: "timeout while reading output" },
  }, now_iso(), { process_generation: 1 });
  const args = { ...ids, problem_text: "timeout token=hidden-value in " + project };
  const preview = diagnostics.codex_analyze_issue(args);
  expect(preview).toMatchObject({ ok: true, diagnosisId: null, diagnosisRecorded: false, analysisScope: "scoped", evidenceTruncated: true });
  expect(storage.all("SELECT * FROM diagnostic_runs")).toEqual([]);
  const result = diagnostics.codex_analyze_issue({ ...args, record: true, include_evidence: false });
  expect(result).toMatchObject({
    diagnosisId: expect.stringMatching(/^diag_/), diagnosisRecorded: true, analysisTimedOut: false,
    likelyRootCause: { evidence: [], evidenceAvailable: true },
  });
  expect(result.findings.every((finding: Payload) => !finding.evidence.length)).toBe(true);
  const runs = storage.all("SELECT * FROM diagnostic_runs"), findings = storage.all("SELECT * FROM diagnostic_findings");
  expect(runs).toHaveLength(1);
  expect(findings).toHaveLength(result.findings.length);
  expect(runs[0].problem_text).not.toContain(project);
  expect(JSON.stringify([runs, findings, preview, result])).not.toMatch(/sensitive directory listing|hidden-value/);
});

it("uses a healthy fixture process and installed history settings without inventing repairs", async () => {
  const { config, service, diagnostics } = fixture("inline", true);
  mkdirSync(config.codex_home);
  writeFileSync(join(config.codex_home, "auth.json"), "{}");
  mkdirSync(config.kb_history_projects_root);
  install_hooks({ codex_home: config.codex_home, state_db: config.state_db_path });
  const client = await service.app();
  const snapshot = vi.spyOn(client, "status_snapshot");
  const initial = client.status_snapshot();
  snapshot.mockReturnValue({
    ...initial, recentEvents: [{ method: "item/completed", params: { ...eventIds, item: { text: "private command output" } } }],
  });
  const details = diagnostics.codex_collect_diagnostics(ids);
  expect(details).toMatchObject({ hookHistoryStatus: "ok", hookInstalled: true, hookDbWritable: true });
  expect(details.appServer.recentEvents).toEqual([{ method: "item/completed", params: eventIds }]);
  expect(JSON.stringify(details)).not.toContain("private command output");
  const result = diagnostics.codex_analyze_issue(ids);
  expect(result).toMatchObject({ likelyRootCause: { category: "no_obvious_issue" }, agentGuidance: { problemState: "no_action" } });
  expect(JSON.stringify(result)).not.toContain("validate_paths_and_config");
});

it("rolls back a diagnostic record if any of its findings cannot be audited", () => {
  const { storage, diagnostics } = fixture();
  storage.connection.exec(`CREATE TRIGGER reject_finding BEFORE INSERT ON diagnostic_findings
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;`);
  expect(() => diagnostics.codex_analyze_issue({ record: true })).toThrow("audit unavailable");
  expect(storage.all("SELECT * FROM diagnostic_runs")).toEqual([]);
});

it.each([
  ["codex_health_summary", { stale_after_minutes: 0 }],
  ["codex_health_summary", { max_recent_errors: 51 }],
  ["codex_collect_diagnostics", { timeline_limit: 501 }],
  ["codex_get_diagnostic_logs", { limit: 1001 }],
  ["codex_get_diagnostic_logs", { max_line_chars: 199 }],
  ["codex_analyze_issue", { event_limit: 101 }],
])("rejects unbounded %s requests", async (tool, args) => {
  const { service } = fixture();
  expect(await service.call(tool, args)).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
});
