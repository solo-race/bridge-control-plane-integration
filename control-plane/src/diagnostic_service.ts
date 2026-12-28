import { attempt_scope_from_args, build_post_repair_guidance, guidance_text } from "./agent_guidance.js";
import { bounded_int, new_id, now_iso, optional_string, required_string, type Payload } from "./common.js";
import { canonical_repair_action, since_iso } from "./diagnostic_payloads.js";
import { uses_tracked_turns } from "./diagnostic_service_evidence.js";
import { DiagnosticReads } from "./diagnostic_service_reads.js";
import { retry_workflow_with_runtime_policy, source_workflow } from "./diagnostic_service_retry.js";
import { redact_payload } from "./diagnostics.js";
import { invalid_argument } from "./errors.js";
import { execution_observation } from "./execution_observation.js";
import { operation_request_from_row, turn_status_has_trusted_terminal_evidence } from "./operation_payloads.js";
import { turn_status_with_history_text, turn_unavailable } from "./operation_service_turns.js";
import { SearchIndex } from "./search.js";
import { OPERATION_ACTIVE_STATUSES } from "./statuses.js";

interface RepairOptions { dry_run: boolean; force: boolean }

function scope(args: Payload) {
  const { operation_id, workflow_id, thread_id, turn_id } = args;
  return { operation_id, workflow_id, thread_id, turn_id };
}

export class DiagnosticService extends DiagnosticReads {
  async codex_repair_issue(args: Payload): Promise<Payload> {
    const requestedAction = required_string(args, "action");
    const action = canonical_repair_action(requestedAction);
    // Only literal booleans can opt out of preview or opt into a forced action.
    const dry_run = args.dry_run !== false;
    const force = args.force === true;
    if (!dry_run && !force && ["force_restart_app_server", "interrupt_turn"].includes(action)) {
      throw invalid_argument("Repair action requires force=true.", { action });
    }

    const repair_run_id = new_id("repair_");
    const snapshot = () => this.codex_collect_diagnostics({ ...scope(args), include_logs: false });
    const before = snapshot();
    const raw = await this.run_repair(action, args, { dry_run, force });
    const after = snapshot();
    const changed = !dry_run && Boolean(
      raw.changed || raw.deletedPromptSubmissions || raw.resetOperationIds?.length || raw.runningOperationIds?.length
      || raw.failedOperationIds?.length || raw.unknownOperationIds?.length || raw.completedOperationIds?.length
      || raw.correctedOperationIds?.length || raw.refreshedFinalReportOperationIds?.length
      || raw.restarted || raw.started || raw.expiredInteractions || raw.interrupted,
    );
    const result = this.ctx.agent_safe_redactor.redact(redact_payload(raw));
    const status = dry_run ? "dry_run" : changed ? "succeeded" : "completed_no_change";
    const { storage } = this.ctx;
    const loop_guard = storage.transaction(() => {
      storage.record_repair_run({
        repair_run_id, diagnosis_id: optional_string(args.diagnosis_id), action, dry_run, force, changed, before, after,
        result, created_at: now_iso(),
      });
      return this.ctx.record_guidance_attempt({
        action, args, result, status, count_attempt: !dry_run && !raw.commandId, force,
      });
    });
    const [scope_type, scope_id] = attempt_scope_from_args(action, args);
    const postRepairGuidance = raw.commandId ? raw.agentGuidance
      : build_post_repair_guidance({ changed, ...result }, { action, scope_type, scope_id, loop_guard });
    return {
      ok: true, repairRunId: repair_run_id, action, requestedAction, dryRun: dry_run, force, changed, before, after, result,
      remainingIssues: after.checks ?? [], loopGuard: loop_guard, postRepairGuidance,
      postRepairGuidanceText: raw.commandId ? raw.agentGuidanceText : guidance_text(postRepairGuidance),
    };
  }

  private async run_repair(action: string, args: Payload, options: RepairOptions): Promise<Payload> {
    const { dry_run } = options;
    const { storage, runtime, lifecycle } = this.ctx;
    switch (action) {
      case "cleanup_prompt_submissions": {
        const olderThanDays = bounded_int(args.older_than_days ?? 30, 1, 3650);
        return {
          dryRun: dry_run, olderThanDays,
          ...this.scope.cleanup_prompts(since_iso(olderThanDays * 1440), dry_run),
        };
      }
      case "recover_stale_operations":
        return this.recover_stale_operations(args, options);
      case "reconcile_operations_with_tracked_turns":
        return this.reconcile_operations_with_tracked_turns(args, options);
      case "refresh_catalog_and_history":
        return this.refresh_catalog_and_history(args, options);
      case "reconcile_workflow_from_thread":
        return this.reconcile_workflow_from_thread(args, options);
      case "retry_workflow_with_runtime_policy":
        return retry_workflow_with_runtime_policy(this.ctx, args, options);
      case "mark_orphaned_after_exit":
        return storage.transaction(() => this.mark_orphaned_after_exit(args, options));
    }

    if (dry_run) return { wouldRun: true, action, message: "Dry run only; no repair action was executed." };
    if (action === "expire_stale_pending_interactions") {
      return { expiredInteractions: this.scope.close_interactions("expired", now_iso(), "Expired by codex_repair_issue.") };
    }
    if (action === "validate_paths_and_config") return this.codex_collect_diagnostics({ include_logs: false });
    // Client-mode repairs must target the central worker, not a second app-server
    // spawned alongside it. The worker records the real attempt after dispatch.
    if (action === "restart_app_server_idle" || action === "force_restart_app_server" || action === "interrupt_turn") {
      const timeout_seconds = bounded_int(args.timeout_seconds ?? 30, 1, 120);
      const interrupt = action === "interrupt_turn";
      const request = interrupt ? { ...scope(args), timeout_seconds }
        : { start_after_restart: true, timeout_seconds, force: action === "force_restart_app_server" };
      if (this.ctx.delegates_control_to_worker()) {
        return this.ctx.enqueue_worker_command(interrupt ? "codex_interrupt_turn" : "codex_restart_app_server", request);
      }
      if (!this.ctx.can_execute_operations()) throw invalid_argument("This MCP process cannot execute runtime repairs.", { action });
      return interrupt ? lifecycle.codex_interrupt_turn({ ...request, _from_repair: true })
        : runtime.codex_restart_app_server({ ...request, _from_repair: true });
    }
    throw invalid_argument("Unsupported repair action.", { action });
  }

  private recover_stale_operations(args: Payload, { dry_run }: RepairOptions): Payload {
    const { storage, operations } = this.ctx;
    const target = Object.entries(scope(args)).map(([key, value]) => [key, optional_string(value)] as const);
    const filter = {
      stale_before: since_iso(bounded_int(args.stale_after_minutes ?? 30, 1, 10080)),
      now: now_iso(), operation_id: optional_string(args.operation_id), limit: 50,
    };
    const recover = () => {
      // Storage handles age, lease expiry and the recovery limit. A thread or
      // workflow constraint further narrows this list, never broadens it.
      const preview = storage.recover_stale_operations({ ...filter, dry_run: true });
      const matchedOperationIds: string[] = [];
      const terminal = ["completedOperationIds", "unknownOperationIds", "failedOperationIds"];
      const groups = ["resetOperationIds", "runningOperationIds", ...terminal];
      for (const operation_id of preview.matchedOperationIds) {
        const row = storage.get_operation(operation_id);
        if (!row || target.some(([key, id]) => id && row[key] !== id)) continue;
        if (!uses_tracked_turns(row) || operations.operation_config_mismatch(row)) continue;
        if (!this.scope.recorded(row)) continue;
        matchedOperationIds.push(operation_id);
        if (!dry_run) {
          const result = storage.recover_stale_operations({ ...filter, operation_id, dry_run });
          for (const group of groups) preview[group].push(...result[group]);
        }
      }
      // Preserve the original wire shape when no attempt became terminal.
      for (const group of terminal) if (!preview[group].length) delete preview[group];
      return { ...preview, dryRun: dry_run, matchedOperationIds, matchedOperationCount: matchedOperationIds.length };
    };
    return dry_run ? recover() : storage.transaction(recover);
  }

  private reconcile_operations_with_tracked_turns(args: Payload, { dry_run }: RepairOptions): Payload {
    const { operations, storage } = this.ctx;
    const filter = { context: this.diagnostic_context(args), limit: 100 };
    const candidates = new Map<string, Payload>();
    for (const row of [...this.premature_terminal_operations(filter), ...this.terminal_reconcile_candidate_operations(filter)]) {
      if (row.operation_id) candidates.set(row.operation_id, row);
    }
    const correctedOperationIds: string[] = [], refreshedFinalReportOperationIds: string[] = [];
    const previews: Payload[] = [];
    for (const [operationId, row] of candidates) {
      const turn_id = optional_string(row.turn_id);
      const thread_id = optional_string(row.thread_id);
      if (!turn_id) continue;
      let turn_status: Payload, history_text: string | null;
      try {
        [turn_status, history_text] = turn_status_with_history_text(this.ctx, {
          turn_id, thread_id, last_messages: 10, message_max_chars: 8000, progress_events: 0,
        }, row.app_server_generation);
      } catch (error) {
        if (!turn_unavailable(this.ctx, error)) throw error;
        const reason = error.code === "CODEX_TURN_NOT_FOUND" ? "tracked turn missing" : "tracked turn inaccessible";
        previews.push({ operationId, action: "skip", reason });
        continue;
      }
      if (dry_run) {
        const trustedTerminal = turn_status_has_trusted_terminal_evidence(turn_status);
        previews.push({
          operationId, turnId: turn_id, threadId: thread_id, currentStatus: row.status,
          targetStatus: trustedTerminal ? turn_status.status || "unknown" : "running", trustedTerminal,
        });
        continue;
      }
      storage.transaction(() => {
        const current = storage.get_operation(operationId);
        if (!current || current.turn_id !== turn_id || current.thread_id !== row.thread_id) return;
        const { status, latest_report_hash } = current;
        const updated = operations.reconcile_operation_with_turn(current, turn_status);
        if (updated.status !== status) correctedOperationIds.push(operationId);
        const report = operations.operation_final_report(updated, { turn_status, history_text, message_max_chars: 8000 });
        if (report && updated.latest_report_hash !== latest_report_hash) refreshedFinalReportOperationIds.push(operationId);
      });
    }
    return {
      dryRun: dry_run, inspectedOperationIds: [...candidates.keys()], wouldReconcile: dry_run, previews,
      correctedOperationIds, refreshedFinalReportOperationIds,
    };
  }

  private refresh_catalog_and_history(args: Payload, { dry_run }: RepairOptions): Payload {
    const { config, catalog, storage, runtime } = this.ctx;
    const searchIndexBefore = this.search_index_snapshot();
    const sizes = () => ({ projects: catalog.projects.size, chats: catalog.chats.size });
    if (dry_run) return {
      dryRun: true, wouldRefreshCatalog: true, wouldRefreshSearchIndex: true, catalog: sizes(), searchIndex: searchIndexBefore,
      hookHistory: runtime.hook_history_snapshot(), changed: false,
    };
    const time_budget_seconds = Math.min(bounded_int(args.timeout_seconds ?? 30, 1, 120), 60);
    catalog.refresh();
    const status = new SearchIndex(config, storage, catalog).refresh({ include_archived: true, time_budget_seconds });
    return {
      dryRun: false, catalog: sizes(), searchIndexBefore, searchIndexAfter: this.search_index_snapshot(),
      searchIndexRefresh: status.to_tool(), hookHistory: runtime.hook_history_snapshot(), changed: true,
    };
  }

  private reconcile_workflow_from_thread(args: Payload, { dry_run }: RepairOptions): Payload {
    const { workflows, storage } = this.ctx;
    const workflow = source_workflow(this.ctx, args);
    const workflowId = workflow.workflow_id;
    const threadId = optional_string(workflow.thread_id);
    if (dry_run) return {
      dryRun: true, changed: false, workflowId, threadId, wouldImportTranscript: !!threadId, wouldRecomputeWorkflowObservation: true,
    };
    const importStatus = workflows.refresh_workflow_thread_tracking(workflow, { thread_id: threadId });
    const status = workflows.workflow_status_payload(storage.get_workflow(workflowId) || workflow, {
      last_messages: 10, message_max_chars: 8000, include_events: true,
    });
    const workflowObservation = status.workflowObservation || {};
    return {
      dryRun: false, changed: !!importStatus.imported, workflowId, threadId, importStatus, workflowObservation,
      candidatePlans: workflowObservation.candidatePlans ?? null, nextRecommendedAction: status.nextRecommendedAction ?? null,
      message: "Review candidatePlans and call codex_adopt_workflow_plan explicitly when a candidate is acceptable.",
    };
  }

  private mark_orphaned_after_exit(args: Payload, { dry_run, force }: RepairOptions): Payload {
    const { runtime, storage } = this.ctx;
    const app = runtime.codex_get_app_server_status({ include_recent_events: false });
    const running = !!app.running;
    if (running && !force && !dry_run) {
      throw invalid_argument("mark_orphaned_after_exit requires stopped app-server or force=true.", {
        action: "mark_orphaned_after_exit", app_server_running: true,
      });
    }
    const operation_id = optional_string(args.operation_id);
    const requestedWorkflow = optional_string(args.workflow_id);
    const requestedThread = optional_string(args.thread_id);
    const requestedTurn = optional_string(args.turn_id);
    const scoped = !!(operation_id || requestedWorkflow || requestedThread || requestedTurn);
    const workflow = requestedWorkflow ? storage.get_workflow(requestedWorkflow) : null;
    const operation = operation_id ? storage.get_operation(operation_id) : null;
    if (operation_id && !operation) throw invalid_argument("Codex operation was not found.", { operation_id });
    if (requestedWorkflow && !workflow) throw invalid_argument("Codex workflow was not found.", { workflow_id: requestedWorkflow });
    if ((operation && ((requestedWorkflow && operation.workflow_id !== requestedWorkflow)
        || (requestedThread && operation.thread_id !== requestedThread) || (requestedTurn && operation.turn_id !== requestedTurn)))
      || (workflow && requestedThread && workflow.thread_id !== requestedThread)) {
      throw invalid_argument("Repair target does not match the recorded scope.");
    }
    const ops = operation ? [operation] : requestedWorkflow ? storage.list_operations_for_workflow(requestedWorkflow, { limit: 20 })
      : storage.list_stale_operations({ stale_before: now_iso(), limit: 50 });
    if (workflow && requestedTurn && ![workflow.plan_turn_id, workflow.execution_turn_id, workflow.review_turn_id]
      .includes(requestedTurn) && !ops.some(row => row.turn_id === requestedTurn)) {
      throw invalid_argument("Repair target does not match the recorded scope.");
    }
    // Never broaden a targeted repair to other operations (or all pending
    // approvals) when a particular ID has no matching active record.
    const candidates = ops.filter(row => (!requestedThread || row.thread_id === requestedThread)
      && (!requestedTurn || row.turn_id === requestedTurn) && operation_request_from_row(row).runner !== "pi_rpc"
      && this.scope.recorded(row));
    const thread_id = requestedThread || optional_string(workflow?.thread_id) || optional_string(operation?.thread_id);
    const workflowId = requestedWorkflow || optional_string(operation?.workflow_id);
    const target = new Set<string>();
    if (requestedTurn) target.add(requestedTurn);
    else {
      if (workflow && !operation) {
        const turn = optional_string(workflow.execution_turn_id) || optional_string(workflow.plan_turn_id);
        if (turn) target.add(turn);
      }
      for (const row of candidates) if (row.turn_id) target.add(row.turn_id);
    }
    const turns = storage.get_running_tracked_turns().filter(row =>
      (!thread_id || thread_id === row.thread_id) && (target.size ? target.has(row.turn_id) : !(operation_id || workflowId))
      && this.scope.recorded(row));
    const operationIds = candidates.filter(row => OPERATION_ACTIVE_STATUSES.has(row.status)).map(row => row.operation_id as string);
    const turnIds = turns.map(row => row.turn_id as string);
    // A passive client or replacement worker has no handle for these
    // generations. Its own stopped process does not prove another one exited.
    const unverified = turns.some(row => row.execution_json || row.process_generation != null)
      || candidates.some(row => row.phase === "recovery_pending" || row.lease_owner);
    const requiresForce = running || unverified;
    const preview = { dryRun: dry_run, appServerRunning: running, requiresForce, operationIds, turnIds, workflowId };
    if (dry_run) return { ...preview, wouldMarkOrphaned: true, changed: false };
    if (turns.some(row => execution_observation(row, row.status).state === "current"))
      throw invalid_argument("The target has current runtime evidence; interrupt that turn instead.");
    if (requiresForce && !force)
      throw invalid_argument("The owning process exit is unverified. Verify it independently before using force=true.");
    const now = now_iso();
    const reason = "Marked orphaned after app-server exit by codex_repair_issue.";
    const fields = { updated_at: now, completed_at: now, last_error: reason };
    for (const id of operationIds) {
      const status = storage.get_operation(id)?.turn_id ? "unknown_after_app_server_exit" : "orphaned";
      storage.update_operation(id, {
        ...fields, status, phase: status, lease_owner: null, lease_expires_at: null, last_heartbeat_at: null,
      });
      storage.update_prompt_submission_by_operation(id, { status, updated_at: now });
    }
    for (const id of turnIds) storage.update_tracked_turn_status(id, { ...fields, status: "unknown_after_app_server_exit" });
    let markedWorkflowId = null;
    const selected = workflowId && storage.get_workflow(workflowId);
    if (selected && this.scope.workflow(selected) && !["completed", "failed", "orphaned_after_app_server_exit"].includes(selected.status)) {
      const status = "orphaned_after_app_server_exit";
      storage.update_workflow(selected.workflow_id, { ...fields, phase: status, status });
      markedWorkflowId = selected.workflow_id;
    }
    const orphanedInteractions = !scoped && !target.size ? this.scope.close_interactions(
      "orphaned_after_app_server_exit", now, reason, app.processGeneration == null ? null : Number(app.processGeneration),
    ) : 0;
    return {
      ...preview, markedOperationIds: operationIds, markedTurnIds: turnIds, markedWorkflowId, orphanedInteractions,
      changed: !!(operationIds.length || turnIds.length || markedWorkflowId || orphanedInteractions),
    };
  }
}
