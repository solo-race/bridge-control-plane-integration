import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { canonical_json, future_iso, now_iso, sha256, type Payload } from "../src/common.js";
import { state_busy } from "../src/errors.js";
import { install_hooks } from "../src/hook_installer.js";
import { operation_request_from_row } from "../src/operation_payloads.js";
import { service_fixture } from "./service_fixture.js";

const old = future_iso(-48 * 3600);
const reconcile = "reconcile_operations_with_tracked_turns";

function fixture(mode: "inline" | "client" | "observe" = "client") {
  const f = service_fixture({ execution_mode: mode });
  const { service, storage, project_id, project } = f;
  const seed = (id: string, extra: Payload = {}) => storage.create_operation({
    operation_id: id, client_request_id: id + "-client", operation_type: "send_message", project_id,
    chat_id: "thread", thread_id: "thread", turn_id: id, cwd: project, status: "running", phase: "running",
    request_json: JSON.stringify({ message: "hidden input" }), updated_at: old, created_at: old, ...extra,
  });
  const register = (turn_id: string, extra: Payload = {}) => storage.upsert_tracked_turn({
    turn_id, thread_id: "thread", status: "running", started_at: old, updated_at: old, ...extra,
  });
  const repair = (action: string, args: Payload = {}) => service.diagnostics.codex_repair_issue({ action, ...args });
  return { ...f, repair, seed, register };
}

it("previews dangerous repairs by default and requires literal force=true to run them", async () => {
  const { service, storage, repair } = fixture();
  for (const action of ["force_restart_app_server", "interrupt_turn"]) {
    expect(await repair(action)).toMatchObject({
      ok: true, action, dryRun: true, changed: false, result: { wouldRun: true }, loopGuard: { attemptCount: 0 },
    });
    expect(await repair(action, { dry_run: "false", force: true })).toMatchObject({ dryRun: true, changed: false });
    for (const force of [false, "false", "true", 1]) {
      await expect(repair(action, { dry_run: false, force })).rejects.toThrow("requires force=true");
    }
  }
  await expect(repair("unexpected", { dry_run: false })).rejects.toThrow("Unsupported repair action");
  expect(service.app_server).toBeNull();
  expect(storage.list_worker_commands()).toEqual([]);
  expect(storage.all("SELECT * FROM repair_runs")).toHaveLength(4);
});

it("queues client runtime repairs once and leaves actual recovery accounting to the worker", async () => {
  const { service, storage, repair } = fixture();
  for (const [action, commandType] of [["restart_app_server_idle", "codex_restart_app_server"], ["interrupt_turn", "codex_interrupt_turn"]]) {
    const result = await repair(action, { dry_run: false, force: true, turn_id: "turn", thread_id: "thread" });
    expect(result).toMatchObject({
      changed: false, result: { commandType, status: "queued" }, loopGuard: { attemptCount: 0 },
      postRepairGuidance: { instructions: [{ toolName: "codex_get_worker_command_status" }] },
    });
    const command = storage.get_worker_command(result.result.commandId)!;
    expect(JSON.parse(command.request_json)).toEqual({ toolName: commandType, arguments: action === "interrupt_turn"
      ? { thread_id: "thread", turn_id: "turn", timeout_seconds: 30 }
      : { start_after_restart: true, force: false, timeout_seconds: 30 } });
  }
  expect(service.app_server).toBeNull();
  expect(storage.list_worker_commands()).toHaveLength(2);
});

it("does not execute a runtime repair from an observer", async () => {
  const { service, repair } = fixture("observe");
  await expect(repair("restart_app_server_idle", { dry_run: false })).rejects.toThrow("cannot execute");
  expect(service.app_server).toBeNull();
});

it("starts the local fixture and interrupts a specific active turn without double-counting the repair", async () => {
  const { service, storage, repair } = fixture("inline");
  const start = await repair("restart_app_server_idle", { dry_run: false });
  expect(start).toMatchObject({
    changed: true, before: { appServer: { running: false } }, after: { appServer: { running: true } },
    loopGuard: { attemptCount: 1, blockedReason: "cooldown_active" },
  });
  const ids = { turn_id: "turn", thread_id: "thread" };
  service.app_server!.tracker.register_turn(ids);
  await expect(repair("mark_orphaned_after_exit", { ...ids, dry_run: false })).rejects.toThrow("requires stopped app-server");
  const interrupted = await repair("interrupt_turn", { ...ids, dry_run: false, force: true });
  expect(interrupted).toMatchObject({
    changed: true, result: { interrupted: true }, loopGuard: { attemptCount: 1 },
    postRepairGuidance: { instructions: [{ toolName: "codex_collect_diagnostics" }] },
  });
  expect(storage.get_tracked_turn("turn")?.status).toBe("interrupted");
  expect(storage.all("SELECT guard_key FROM agent_guidance_attempts")).toHaveLength(2);
});

it("previews stale recovery and respects foreign leases, scope, and existing acceptance receipts", async () => {
  const { repair, seed, storage } = fixture();
  const start = { status: "starting_thread", phase: "starting_thread", turn_id: null };
  seed("queued", start);
  seed("foreign", { ...start, lease_owner: "peer", lease_expires_at: future_iso(300) });
  seed("accepted", { ...start, turn_id: "accepted" });
  const args = { stale_after_minutes: 1, operation_id: "queued" };
  expect(await repair("recover_stale_operations", args)).toMatchObject({
    dryRun: true, result: { matchedOperationIds: ["queued"] }, loopGuard: { attemptCount: 0 },
  });
  expect(storage.get_operation("queued")?.status).toBe("starting_thread");
  const result = await repair("recover_stale_operations", { ...args, dry_run: false });
  expect(result).toMatchObject({
    changed: true, result: { resetOperationIds: ["queued"] }, loopGuard: { attemptCount: 1, allowed: false },
    postRepairGuidance: { problemState: "wait" },
  });
  expect(storage.get_operation("queued")?.status).toBe("queued");
  expect(storage.get_operation("accepted")?.status).toBe("starting_thread");
  expect(await repair("recover_stale_operations", { dry_run: false })).toMatchObject({
    changed: true, result: { matchedOperationIds: ["accepted"], runningOperationIds: ["accepted"] },
  });
  expect(storage.get_operation("accepted")?.status).toBe("running");
  expect(storage.get_operation("foreign")?.lease_owner).toBe("peer");
  const audit = storage.get("SELECT * FROM repair_runs WHERE repair_run_id = ?", [result.repairRunId]);
  expect(audit).toMatchObject({ dry_run: 0, changed: 1, action: "recover_stale_operations" });
  expect(JSON.stringify(audit)).not.toContain("hidden input");
});

it("reports terminal recovery of exhausted attempts in the result and repair journal", async () => {
  const { repair, storage, seed } = fixture();
  seed("exhausted", {
    status: "starting_turn", phase: "starting_turn", turn_id: null, attempt_count: 3, max_attempts: 3,
  });
  const args = { operation_id: "exhausted", stale_after_minutes: 1 };
  expect(await repair("recover_stale_operations", args)).toMatchObject({ changed: false });
  const result = await repair("recover_stale_operations", { ...args, dry_run: false });
  expect(storage.get_operation("exhausted")?.status).toBe("failed");
  expect(result).toMatchObject({ changed: true, result: { failedOperationIds: ["exhausted"], resetOperationIds: [] } });
  expect(storage.get("SELECT changed FROM repair_runs WHERE repair_run_id = ?", [result.repairRunId])?.changed).toBe(1);
});

it("caps recovery candidates and rejects out-of-range repair limits", async () => {
  const { repair, seed } = fixture();
  for (let i = 0; i < 105; i++) {
    seed("stale" + i, { status: "starting_thread", phase: "starting_thread" });
  }
  expect((await repair("recover_stale_operations")).result.matchedOperationCount).toBe(50);
  expect((await repair(reconcile)).result.inspectedOperationIds).toHaveLength(100);
  await expect(repair("recover_stale_operations", { stale_after_minutes: 0 })).rejects.toThrow("between");
  await expect(repair("cleanup_prompt_submissions", { older_than_days: 3651 })).rejects.toThrow("between");
});

it("reopens premature completion and invalidates an untrusted final report only for the selected turn", async () => {
  const { service, seed, register, storage, repair } = fixture();
  for (const id of ["first", "second"]) {
    seed(id, { status: "completed", phase: "completed", completed_at: old, latest_report_hash: "old", final_report_json: "{}" });
    register(id);
  }
  const args = { operation_id: "first" };
  expect(service.diagnostics.codex_collect_diagnostics(args).prematureTerminalOperations).toMatchObject([{ operationId: "first" }]);
  const preview = await repair(reconcile, args);
  expect(preview.result.previews).toEqual([{
    operationId: "first", threadId: "thread", turnId: "first", currentStatus: "completed", targetStatus: "running", trustedTerminal: false,
  }]);
  expect(storage.get_operation("first")?.status).toBe("completed");
  expect((await repair(reconcile, { ...args, dry_run: false, turn_id: "second" })).result.inspectedOperationIds).toEqual([]);
  expect((await repair(reconcile, { ...args, dry_run: false })).result.correctedOperationIds).toEqual(["first"]);
  expect(storage.get_operation("first")).toMatchObject({ status: "running", latest_report_hash: null, final_report_json: null });
  expect(storage.get_operation("second")?.status).toBe("completed");
});

it("diagnoses trusted terminal evidence and hashes the full final report, not an 8K preview", async () => {
  const { service, seed, storage, repair, config } = fixture("inline");
  mkdirSync(config.codex_home);
  writeFileSync(join(config.codex_home, "auth.json"), "{}");
  mkdirSync(config.kb_history_projects_root);
  install_hooks({ codex_home: config.codex_home, state_db: config.state_db_path });
  const { tracker } = await service.app();
  const text = "result".repeat(2000);
  seed("done", { updated_at: now_iso() });
  tracker.register_turn({ turn_id: "done", thread_id: "thread" });
  tracker.record_event({ method: "turn/completed", params: {
    threadId: "thread", turn: { id: "done", items: [{ type: "agentMessage", text }] },
  } });
  const args = { operation_id: "done" };
  const diagnostics = service.diagnostics.codex_collect_diagnostics(args);
  expect(diagnostics.checks).toContainEqual(expect.objectContaining({
    name: "terminal_reconcile_stuck", status: "warning", suggestedAction: reconcile,
  }));
  const logs = vi.spyOn(service.diagnostics, "codex_get_diagnostic_logs");
  const analysis = service.diagnostics.codex_analyze_issue(args);
  expect(analysis.likelyRootCause.category).toBe("terminal_reconcile_stuck");
  expect(logs).not.toHaveBeenCalled();
  expect((await repair(reconcile, args)).result.previews[0]).toMatchObject({ trustedTerminal: true, targetStatus: "completed" });
  expect(storage.get_operation("done")?.status).toBe("running");
  const applied = await repair(reconcile, { ...args, dry_run: false });
  expect(applied).toMatchObject({
    changed: true, result: { correctedOperationIds: ["done"], refreshedFinalReportOperationIds: ["done"] },
  });
  const final = storage.get_operation("done")!;
  const digest = sha256(canonical_json({ text, structured: null, schemaHash: null }));
  expect(final).toMatchObject({ status: "completed", latest_report_hash: digest });
  expect(JSON.parse(final.final_report_json).text).toBe(text);
  expect(JSON.stringify(applied)).not.toContain("resultresult");
});

it("does not resurrect a failed operation or settle an unknown/missing turn on a repair", async () => {
  const { seed, storage, repair } = fixture();
  seed("missing");
  seed("failed", { status: "failed", phase: "failed", last_error: "failure", completed_at: old });
  const result = await repair(reconcile, { dry_run: false });
  expect(result.changed).toBe(false);
  expect(result.result.previews).toContainEqual({ operationId: "missing", action: "skip", reason: "tracked turn missing" });
  expect(storage.get_operation("failed")?.status).toBe("failed");
  expect(storage.get_operation("missing")?.status).toBe("running");
});

it.each([state_busy("attempt changed"), new TypeError("unexpected turn read")])(
  "does not report a failed turn read as missing evidence: %s", async error => {
    const { seed, register, service, repair, storage } = fixture();
    seed("active");
    register("active");
    vi.spyOn(storage, "get_last_tracked_turn_messages").mockImplementation(() => { throw error; });
    expect(() => service.diagnostics.codex_collect_diagnostics({ operation_id: "active" })).toThrow(error);
    await expect(repair(reconcile, { dry_run: false })).rejects.toBe(error);
    expect(storage.get_operation("active")?.status).toBe("running");
    expect(storage.all("SELECT * FROM repair_runs")).toEqual([]);
  },
);

it("does not recommend reconciliation using a different attempt or revoked turn grant", async () => {
  const { seed, register, service, repair, config, project_id, project } = fixture();
  seed("active", { app_server_generation: 1 });
  seed("inaccessible");
  for (const turn_id of ["active", "inaccessible"]) {
    register(turn_id, { process_generation: 2, status: "completed", completed_at: old, final_message: "private" });
  }
  const stuck = (operation_id: string) => service.diagnostics.codex_collect_diagnostics({ operation_id })
    .checks.some((row: Payload) => row.name === "terminal_reconcile_stuck");
  expect(stuck("active")).toBe(false);
  config.bind_projects({ [project_id]: project });
  expect(stuck("inaccessible")).toBe(false);
  expect((await repair(reconcile, { operation_id: "inaccessible" })).result.previews).toEqual([
    { operationId: "inaccessible", action: "skip", reason: "tracked turn inaccessible" },
  ]);
});

it("limits post-exit orphaning to the workflow target and does not touch unrelated or Pi work", async () => {
  const { storage, project_id, seed, register, repair } = fixture();
  const workflow_id = "workflow";
  storage.create_workflow({
    workflow_id, project_id, thread_id: "thread", plan_turn_id: "target", phase: "planning", status: "planning",
    client_request_id: "prepare", created_at: old, updated_at: old,
  });
  seed("target", { workflow_id });
  seed("unrelated");
  seed("pi", { request_json: JSON.stringify({ runner: "pi_rpc" }) });
  register("target");
  register("unrelated");
  const args = { operation_id: "target", turn_id: "target" };
  const dry = await repair("mark_stale_turns_orphaned", args);
  expect(dry).toMatchObject({
    action: "mark_orphaned_after_exit", requestedAction: "mark_stale_turns_orphaned", changed: false,
    result: { wouldMarkOrphaned: true, turnIds: ["target"], operationIds: ["target"], workflowId: workflow_id },
  });
  expect(storage.get_tracked_turn("target")?.status).toBe("running");
  for (const extra of [{ operation_id: "unknown" }, { turn_id: "unrelated" }, { thread_id: "other" }]) {
    await expect(repair("mark_orphaned_after_exit", { ...args, ...extra, dry_run: false })).rejects.toThrow();
  }
  const applied = await repair("mark_stale_turns_orphaned", { ...args, dry_run: false });
  expect(applied.result).toMatchObject({ markedTurnIds: ["target"], markedOperationIds: ["target"], markedWorkflowId: workflow_id });
  expect(storage.get_tracked_turn("target")?.status).toBe("unknown_after_app_server_exit");
  expect(storage.get_operation("target")?.status).toBe("unknown_after_app_server_exit");
  expect(storage.get_workflow(workflow_id)?.status).toBe("orphaned_after_app_server_exit");
  expect(storage.get_operation("unrelated")?.status).toBe("running");
  expect(storage.get_tracked_turn("unrelated")?.status).toBe("running");
  await repair("mark_orphaned_after_exit", { dry_run: false });
  expect(storage.get_operation("pi")?.status).toBe("running");
});

it("expires stale interactions and removes only terminal prompts beyond the requested retention period", async () => {
  const { storage, project_id, repair } = fixture();
  for (const [id, status, timestamp] of [["old", "failed", old], ["new", "completed", now_iso()], ["running", "running", old]]) {
    storage.create_prompt_submission({
      prompt_submission_id: id, project_id, project_path_key: "key", operation_type: "start_chat", prompt_hash: id,
      prompt_normalized: "prompt", prompt_preview: "preview", status, created_at: timestamp, updated_at: timestamp,
    });
  }
  for (const [interaction_id, expires_at] of [["stale", old], ["pending", future_iso(600)]]) {
    storage.upsert_pending_interaction({
      interaction_id, app_server_request_id: interaction_id, method: "item/commandExecution/requestApproval",
      status: "pending", params_json: "{}", created_at: old, expires_at, process_generation: 1,
    });
  }
  const action = "cleanup_prompt_submissions";
  expect((await repair(action, { older_than_days: 1 })).result).toMatchObject({ matchedPromptSubmissions: 1, deletedPromptSubmissions: 0 });
  expect((await repair(action, { older_than_days: 1, dry_run: false })).result.deletedPromptSubmissions).toBe(1);
  expect(storage.list_prompt_submissions({})).toHaveLength(2);
  expect((await repair("expire_stale_pending_interactions", { dry_run: false })).result.expiredInteractions).toBe(1);
  expect(storage.list_pending_interactions({ status: "pending" })).toMatchObject([{ interaction_id: "pending" }]);
});

it("supports the catalog aliases, reindexes the fixture only on apply, and can rerun path diagnostics", async () => {
  const { repair, service } = fixture();
  const refresh = vi.spyOn(service.catalog, "refresh");
  const preview = await repair("rebuild_search_index");
  expect(preview).toMatchObject({
    action: "refresh_catalog_and_history", changed: false, result: { wouldRefreshCatalog: true, wouldRefreshSearchIndex: true },
  });
  expect(refresh).not.toHaveBeenCalled();
  expect(await repair("refresh_catalog", { dry_run: false, timeout_seconds: 5 })).toMatchObject({
    changed: true, result: { catalog: { projects: 1 }, searchIndexAfter: { docCount: 0 } },
  });
  expect(refresh).toHaveBeenCalled();
  expect(await repair("validate_paths_and_config", { dry_run: false })).toMatchObject({ changed: false, result: { ok: true } });
});

it("imports a workflow only explicitly and never auto-adopts a candidate plan", async () => {
  const { service, project_id, project, config, repair, storage, register } = fixture();
  const workflow_id = "recover";
  storage.create_workflow({
    workflow_id, thread_id: "thread", project_id, plan_turn_id: "original", client_request_id: "plan",
    phase: "failed", status: "failed", created_at: old, updated_at: old,
  });
  register("original", { status: "failed", completed_at: old });
  const frames = [
    ["session_meta", { id: "thread", cwd: project }], ["turn_context", { turn_id: "candidate" }],
    ["response_item", { type: "message", role: "assistant", content: "<proposed_plan>Test and implement.</proposed_plan>" }],
    ["event_msg", { type: "task_complete", turn_id: "candidate" }],
  ];
  writeFileSync(join(config.sessions_dir, "rollout-thread.jsonl"), frames.map(([type, payload], i) =>
    JSON.stringify({ type, payload, timestamp: future_iso(-100 + i) })).join("\n") + "\n");
  const refresh = vi.spyOn(service.workflows, "refresh_workflow_thread_tracking");
  expect(await repair("workflow_thread_reconcile", { workflow_id })).toMatchObject({
    changed: false, result: { wouldImportTranscript: true, wouldRecomputeWorkflowObservation: true },
  });
  expect(refresh).not.toHaveBeenCalled();
  expect(storage.get_tracked_turn("candidate")).toBeNull();
  expect(await repair("reconcile_workflow_from_thread", { workflow_id, dry_run: false })).toMatchObject({
    changed: true, result: {
      workflowId: workflow_id, message: expect.stringContaining("explicitly"),
      candidatePlans: [{ turnId: "candidate", quality: "valid_plan" }],
    },
  });
  expect(refresh).toHaveBeenCalled();
  expect(storage.get_workflow(workflow_id)).toMatchObject({
    latest_plan_hash: null, plan_turn_id: "original", execution_operation_id: null,
  });
  expect(storage.list_workflow_events(workflow_id).some(e => e.event_type === "workflow_plan_adopted")).toBe(false);
});

it("retries a failed plan with a new runtime policy, linked lineage and a replay-safe request ID", async () => {
  const { storage, service, project_id, repair } = fixture();
  const first = await service.workflows.codex_start_plan_workflow({
    project_id, message: "Prepare a design plan", client_request_id: "initial", goal: "deliver",
  });
  const action = "retry_workflow_with_runtime_policy", workflow_id = first.workflowId;
  const preview = await repair(action, { workflow_id, sandbox: "read-only" });
  expect(preview).toMatchObject({
    dryRun: true, result: { wouldCreateWorkflow: true, runtimePolicy: { effectiveSandbox: "read-only" } },
  });
  const args = {
    workflow_id, sandbox: "danger-full-access", approval_policy: "never", client_request_id: "retry", dry_run: false,
  };
  await expect(repair(action, args)).rejects.toThrow("requires a terminal");
  const failed = { status: "failed", phase: "failed", last_error: "sandbox", updated_at: old, completed_at: old };
  storage.update_operation(first.planOperationId, failed);
  storage.update_workflow(workflow_id, failed);
  const applied = await repair(action, { ...args, reason: "sandbox retry token=hidden-value" });
  expect(applied).toMatchObject({
    changed: true, result: {
      replacesWorkflowId: workflow_id, idempotent: false,
      runtimePolicy: { effectiveSandbox: "danger-full-access", effectiveApprovalPolicy: "never" },
      newWorkflow: { workflowRetryState: { replacesWorkflowId: workflow_id } },
    },
  });
  const { newWorkflowId, newPlanOperationId } = applied.result;
  const request = operation_request_from_row(storage.get_operation(newPlanOperationId)!);
  expect(request).toMatchObject({ sandbox: "danger-full-access", approval_policy: "never", message: "Prepare a design plan" });
  expect((await repair("retry_workflow", args)).result).toMatchObject({ idempotent: true, newWorkflowId });
  expect(storage.list_workflows()).toHaveLength(2);
  expect(storage.get_operation(first.planOperationId)?.status).toBe("failed");
  expect(service.workflows.codex_get_workflow_status({ workflow_id }).workflowRetryState).toMatchObject({
    replacedByWorkflowId: newWorkflowId,
  });
  const lineage = storage.list_workflow_events(workflow_id).filter(e => e.event_type === "workflow_retry_created");
  expect(lineage).toHaveLength(1);
  expect(JSON.stringify([lineage, applied, storage.all("SELECT * FROM repair_runs")])).not.toContain("hidden-value");
  expect(service.app_server).toBeNull();
});

it("never accepts an active turn as evidence for an undispatched steer or a settled Pi attempt", async () => {
  const { seed, register, service, repair, storage } = fixture();
  register("prior", { status: "completed", completed_at: now_iso(), final_message: "not from this attempt" });
  seed("steer", { operation_type: "steer_turn", turn_id: "prior", status: "queued", phase: "queued" });
  seed("pi", {
    request_json: JSON.stringify({ runner: "pi_rpc" }), result_json: JSON.stringify({ settledAt: now_iso() }),
    status: "completed", phase: "completed", completed_at: now_iso(),
  });
  expect(service.diagnostics.codex_collect_diagnostics({ operation_id: "steer" }).checks
    .some((row: Payload) => row.name === "terminal_reconcile_stuck")).toBe(false);
  expect(service.diagnostics.codex_health_summary({ operation_id: "pi" }).historicalDebt.prematureTerminalOperationCount).toBe(0);
  expect((await repair(reconcile, { dry_run: false })).result.inspectedOperationIds).toEqual([]);
  expect(storage.get_operation("steer")?.status).toBe("queued");
  expect(storage.get_operation("pi")?.status).toBe("completed");
});

it("rejects inconsistent workflow/turn orphaning and restricts stale recovery to the specified thread", async () => {
  const { repair, storage, project_id, seed, register } = fixture();
  storage.create_workflow({
    workflow_id: "target", thread_id: "thread", project_id, plan_turn_id: "first", client_request_id: "plan",
    phase: "planning", status: "planning", created_at: old, updated_at: old,
  });
  seed("first", { status: "starting_turn", phase: "starting_turn", workflow_id: "target" });
  seed("second", { status: "starting_turn", phase: "starting_turn", thread_id: "other" });
  register("first");
  register("second", { thread_id: "other" });
  await expect(repair("mark_orphaned_after_exit", { dry_run: false, workflow_id: "target", turn_id: "second" }))
    .rejects.toThrow("scope");
  expect(storage.get_workflow("target")?.status).toBe("planning");
  expect((await repair("recover_stale_operations", { dry_run: false, thread_id: "thread" })).result.matchedOperationIds)
    .toEqual(["first"]);
  expect(storage.get_operation("second")?.status).toBe("starting_turn");
});

it("refuses to relabel an existing workflow on conflicting retry IDs, including under inherited policy", async () => {
  const { storage, service, project_id } = service_fixture({ execution_mode: "client", inherit_permissions: true });
  const action = "retry_workflow_with_runtime_policy";
  const create = (client_request_id: string) => service.workflows.codex_start_plan_workflow({
    project_id, client_request_id, message: "Plan " + client_request_id,
  });
  const first = await create("first"), second = await create("second");
  const args = {
    action, workflow_id: first.workflowId, dry_run: false, force: true,
    sandbox: "danger-full-access", approval_policy: "never",
  };
  await expect(service.diagnostics.codex_repair_issue({ ...args, client_request_id: "second" })).rejects.toThrow("already belongs");
  expect(storage.list_workflows()).toHaveLength(2);
  const result = await service.diagnostics.codex_repair_issue(args);
  const request = operation_request_from_row(storage.get_operation(result.result.newPlanOperationId)!);
  expect(request).toMatchObject({ sandbox: "danger-full-access", approval_policy: "never" });
  expect(result.result.runtimePolicy).toMatchObject({ source: "codex", effectiveSandbox: "danger-full-access", effectiveApprovalPolicy: "never" });
  const repeated = await service.diagnostics.codex_repair_issue(args);
  expect(repeated.result).toMatchObject({ idempotent: true, newWorkflowId: result.result.newWorkflowId });
  expect(storage.list_workflows()).toHaveLength(3);
  const changed = await service.diagnostics.codex_repair_issue({ ...args, sandbox: "read-only" });
  expect(changed.result.newWorkflowId).not.toBe(result.result.newWorkflowId);
  expect(changed.result.runtimePolicy).toMatchObject({ requestedSandbox: "read-only", effectiveSandbox: "read-only" });
  expect(JSON.parse(storage.get_workflow(second.workflowId)!.metadata_json)).not.toHaveProperty("replacesWorkflowId");
});

it("rejects workflow retries and transcript imports after project binding changes", async () => {
  const { service, storage, config, project_id } = fixture();
  const start = await service.workflows.codex_start_plan_workflow({ project_id, message: "Plan", client_request_id: "initial" });
  config.bind_projects({ [project_id]: config.sessions_dir });
  for (const action of ["reconcile_workflow_from_thread", "retry_workflow_with_runtime_policy"]) {
    await expect(service.diagnostics.codex_repair_issue({ action, workflow_id: start.workflowId, dry_run: false, force: true }))
      .rejects.toThrow("binding is no longer valid");
  }
  expect(storage.list_workflows()).toHaveLength(1);
});
