import { existsSync } from "node:fs";
import { bounded_int, canonical_json, isObject, new_id, now_iso, optional_string, type Payload } from "./common.js";
import {
  diagnosis_confidence, filter_operations_for_context, health_next_action, operation_summary_to_tool,
  prompt_submission_summary_to_tool, recent_error_events, recommended_actions_from_checks,
  since_iso, unique_strings, workflow_summary_to_tool,
} from "./diagnostic_payloads.js";
import { DiagnosticEvidence } from "./diagnostic_service_evidence.js";
import { analyze_context, event_to_tool, overall_status, read_log_files, redact_payload, redact_text } from "./diagnostics.js";
import { execution_observation } from "./execution_observation.js";
import { diagnostic_log_path, rotated_log_paths } from "./logging_utils.js";
import { runtime_health_subset } from "./runtime_capabilities.js";
import { contract_version_block } from "./tool_schemas.js";

function hook_fields(hookHistory: Payload): Payload {
  return {
    hookHistory, hookHistoryStatus: hookHistory.status, lastHookEventAt: hookHistory.lastHookEventAt,
    hookInstalled: hookHistory.installed, hookDbWritable: hookHistory.dbWritable,
  };
}

function compact_evidence_entry(entry: unknown): [Payload, boolean] {
  if (!isObject(entry)) {
    const summary = redact_text(entry, { max_chars: 500 });
    return [{ kind: "text", summary }, String(entry).length > summary.length];
  }
  const payload = isObject(entry.payload) ? entry.payload : {};
  const summary = redact_text(entry.message || entry.summary || entry.raw || payload.method || payload.type
    || entry.method || entry.eventType || entry.category || "", { max_chars: 500 });
  const fields: Payload = {
    kind: String(entry.source || entry.kind || entry.type || "evidence"),
    eventId: entry.eventId || entry.id, method: entry.method || payload.method,
    category: entry.category, severity: entry.severity, timestamp: entry.timestamp || entry.createdAt || entry.receivedAt,
    operationId: entry.operationId || payload.operationId, workflowId: entry.workflowId || payload.workflowId,
    threadId: entry.threadId || payload.threadId || payload.reviewThreadId,
    turnId: entry.turnId || payload.turnId || payload.reviewTurnId, summary,
  };
  const compact = Object.fromEntries(Object.entries(fields)
    .filter(([, value]) => value != null && value !== "" && !(Array.isArray(value) && !value.length)));
  const size = Array.from(canonical_json(entry, true)).length;
  return [compact, size > 500 || size > Array.from(canonical_json(compact, true)).length];
}

function compact_analysis_evidence(analysis: Payload, include_evidence: boolean): boolean {
  let truncated = false;
  // The root cause references a finding. Process it only once so a second
  // compaction cannot discard evidence or overwrite evidenceAvailable.
  for (const item of new Set<Payload>([...analysis.findings, analysis.likelyRootCause])) {
    if (!Array.isArray(item?.evidence)) continue;
    const entries: Payload[] = [];
    for (const entry of item.evidence.slice(0, 10)) {
      const [compact, shortened] = compact_evidence_entry(entry);
      entries.push(compact);
      truncated ||= shortened;
    }
    truncated ||= item.evidence.length > entries.length;
    item.evidenceTruncated = truncated;
    if (!include_evidence) item.evidenceAvailable = entries.length > 0;
    item.evidence = include_evidence ? entries : [];
  }
  return truncated;
}

export class DiagnosticReads extends DiagnosticEvidence {
  private defaults(): Payload {
    const { config } = this.ctx;
    return {
      defaultModel: config.default_model,
      permissionMode: config.inherit_permissions ? "inherit" : "configured",
      allowedSandboxes: config.allowed_sandboxes, allowedApprovalPolicies: config.allowed_approval_policies,
      defaultApprovalPolicy: config.inherit_permissions ? null : config.default_approval_policy,
      defaultSandboxPolicy: config.inherit_permissions ? null : config.default_sandbox_policy,
      startAppServerForReadTools: false, // Retain the v1 passive-read hint for clients, not as a setting.
    };
  }

  private collect_snapshot(args: Payload, health: boolean, event_limit: number, staleAfterMinutes: number) {
    const { storage, runtime, catalog } = this.ctx;
    const sinceMinutes = bounded_int(args.since_minutes ?? 120, 1, 10080);
    const context = this.diagnostic_context(args);
    const { operationId, workflowId, threadId, turnId, workflow, actionId, commandId } = context;
    const scoped = !!(operationId || workflowId || threadId || turnId || (!health && (actionId || commandId)));
    if (!health && args.refresh_catalog) catalog.refresh();
    const app = runtime.codex_get_app_server_status({ include_recent_events: !health });
    if (Array.isArray(app.recentEvents)) {
      // Raw event parameters can include prompt text, file contents or command
      // output. They belong only in explicit, redacted audit log requests.
      app.recentEvents = this.scope.events(app.recentEvents.map(({ method, params }: Payload) => ({
        method, params: { threadId: params?.threadId ?? params?.thread?.id ?? null, turnId: params?.turnId ?? params?.turn?.id ?? null },
      })));
    }
    const pending = this.pending_interactions_for_diagnostics(context, { limit: health ? 20 : 50 });
    if (this.scope.bound) {
      app.activeTurns = this.scope.events(app.activeTurns || []);
      if ("activeTurnCount" in app) app.activeTurnCount = app.activeTurns.length;
      if ("workerDerivedActiveTurns" in app) app.workerDerivedActiveTurns = app.activeTurns;
      if ("pendingInteractions" in app) app.pendingInteractions = pending;
      if ("lastError" in app) app.lastError = null; // Process-level errors have no project receipt.
    }
    const workflows = workflow ? [workflow] : scoped || health ? [] : storage.list_workflows({ limit: 20 })
      .filter(row => this.scope.workflow(row));
    const events = this.scope.app_events({
      thread_id: threadId, turn_id: turnId, since: since_iso(sinceMinutes), limit: event_limit,
    }).map(row => event_to_tool(row, { include_payload: false }));
    const stale = filter_operations_for_context(context, storage.list_stale_operations({
      stale_before: since_iso(staleAfterMinutes), limit: 50,
    })).filter(row => {
      if (!this.scope.recorded(row)) return false;
      const turn = row.turn_id && storage.get_tracked_turn(row.turn_id);
      const evidence = turn && turn.thread_id === row.thread_id && turn.process_generation === row.app_server_generation ? turn : row;
      return execution_observation(evidence, row.status).state !== "current";
    }).slice(0, 20);
    const premature = this.premature_terminal_operations({ context, limit: 20 });
    const log_path = diagnostic_log_path();
    const hook = runtime.hook_history_snapshot();
    // Historical debt is visible in global health but never blocks readiness
    // for unrelated new tasks. Targeted diagnostics still report it as a check.
    const checks = this.diagnostic_checks({
      app_status: app, pending_interactions: pending, workflows, event_pointers: events, log_path, hook_history: hook,
      stale_operations: !health || scoped ? stale : [], premature_terminal_operations: !health || scoped ? premature : [],
    });
    return { context, sinceMinutes, scoped, app, pending, workflows, events, stale, premature, log_path, hook, checks };
  }

  codex_health_summary(args: Payload): Payload {
    const { config, storage, runtime_capabilities_cache, runtime_capabilities_cache_at } = this.ctx;
    const staleAfterMinutes = bounded_int(args.stale_after_minutes ?? 30, 1, 10080);
    const max_errors = bounded_int(args.max_recent_errors ?? 5, 0, 50);
    const generatedAt = now_iso();
    const { context, sinceMinutes, scoped, app, pending, events, stale, premature, hook, checks } =
      this.collect_snapshot(args, true, 50, staleAfterMinutes);
    const { operationId, workflowId, threadId, turnId } = context;
    const activeTurns = this.active_turns_snapshot(app);
    const stallSupervisor = this.stall_supervisor_snapshot(activeTurns, pending);
    const recentErrors = (args.include_recent_errors ?? true) ? recent_error_events(events).slice(0, max_errors) : [];
    const historical = scoped ? [] : storage.list_workflows({ limit: 50 }).filter(row => this.scope.workflow(row));
    const recommendations = recommended_actions_from_checks(checks);
    const scopedStale = scoped ? stale : [];
    if (scopedStale.length) recommendations.unshift("recover_stale_operations");
    const nextRecommendedAction = health_next_action({
      app_status: app, pending_interactions: pending, stale_operations: scopedStale, recent_errors: recentErrors, checks,
    });
    const age = runtime_capabilities_cache && runtime_capabilities_cache_at != null
      ? Math.trunc(performance.now() / 1000 - runtime_capabilities_cache_at) : null;
    const pollRecommended = !!(activeTurns.length || pending.length || scopedStale.length);
    const staleOperations = redact_payload(stale.map(operation_summary_to_tool));
    const prematureTerminalOperations = redact_payload(premature.map(operation_summary_to_tool));
    const debt = !!(stale.length || premature.length);
    const result = {
      ok: true, generatedAt, version: contract_version_block({ generated_at: generatedAt }), overallStatus: overall_status(checks),
      filters: { operationId, workflowId, threadId, turnId, sinceMinutes, staleAfterMinutes },
      appServer: {
        running: app.running ?? null, started: app.started ?? null, pid: app.pid ?? null,
        runningMeaning: app.runningMeaning ?? "owned_process", pidMeaning: app.pidMeaning ?? "app_server",
        processGeneration: app.processGeneration ?? null, pendingRequests: app.pendingRequests ?? 0,
        codexBinaryPath: app.codexBinaryPath || config.codex_binary_path,
        codexBinaryExists: app.codexBinaryExists ?? existsSync(config.codex_binary_path),
      },
      activeWork: {
        pendingRequests: app.pendingRequests ?? 0, activeTurns, pendingInteractions: pending, activeTurnCount: activeTurns.length,
        pendingInteractionCount: pending.length, staleActiveRecordsExcluded: app.staleActiveRecordsExcluded ?? 0,
      },
      stallSupervisor,
      historicalDebt: {
        staleOperationCount: stale.length, prematureTerminalOperationCount: premature.length,
        orphanedWorkflowCount: historical.filter(row => row.phase === "orphaned_after_app_server_exit").length,
        staleOperations: staleOperations.slice(0, 10), prematureTerminalOperations: prematureTerminalOperations.slice(0, 10),
        blocksReadiness: scoped && debt, nextRecommendedAction: debt ? "run_targeted_cleanup" : "none",
        agentGuidanceText: debt && !scoped
          ? "Это исторический долг state DB. Он не должен блокировать новые задачи, пока worker, очередь и app-server сейчас готовы." : null,
      },
      staleOperations, prematureTerminalOperations, recentErrors,
      paths: {
        codexBinaryPath: config.codex_binary_path, mcpStateDb: config.state_db_path, kbHistoryProjectsRoot: config.kb_history_projects_root,
      },
      ...hook_fields(hook),
      runtimeCapabilities: runtime_health_subset(runtime_capabilities_cache, { cache_age_seconds: age }),
      configHints: {
        ...this.defaults(), turnStallTimeoutSeconds: stallSupervisor.timeoutSeconds, stalledTurnAction: stallSupervisor.mode,
      },
      recommendedActions: unique_strings(recommendations), nextRecommendedAction,
      recommendedPollAfterSeconds: pollRecommended ? 15 : 0, pollRecommended,
    };
    return this.ctx.finalize_public_result("codex_health_summary", this.ctx.attach_agent_guidance(result, { surface: "health_summary" }));
  }

  codex_collect_diagnostics(args: Payload): Payload {
    const { config } = this.ctx;
    const log_limit = bounded_int(args.log_limit ?? 50, 1, 500);
    const event_limit = bounded_int(args.event_limit ?? 100, 1, 500);
    const timeline_limit = bounded_int(args.timeline_limit ?? 100, 1, 500);
    const { context, sinceMinutes, app, pending, workflows, events, premature, log_path, hook, checks } =
      this.collect_snapshot(args, false, event_limit, 30);
    const { operationId, workflowId, threadId, turnId, actionId, commandId, workflow } = context;
    checks.push(...this.terminal_reconcile_stuck_checks(context));
    const correlation = this.diagnostic_correlation(context);
    const timeline_events = (args.include_timeline ?? true) ? Math.min(timeline_limit, 100) : 0;
    const progress = this.scope.progress({ thread_id: threadId, turn_id: turnId, limit: Math.max(timeline_events, event_limit) });
    const progressJournal = this.progress_journal_snapshot(context, progress.rows.slice(-event_limit), progress.count);
    let workflowObservation = null;
    if (workflow) {
      try {
        const status = this.ctx.workflows.workflow_status_payload(workflow, {
          last_messages: 5, message_max_chars: 8000, include_events: false, read_only: true,
        });
        workflowObservation = status.workflowObservation ?? null;
      } catch (error) {
        workflowObservation = { available: false, error: redact_text(error instanceof Error ? error.message : error, { max_chars: 500 }) };
      }
    }
    const timeline = timeline_events ? this.diagnostic_timeline({
      context, app_events: events, pending_interactions: pending, progress_rows: progress.rows.slice(-timeline_events), limit: timeline_limit,
    }) : [];
    const result: Payload = {
      ok: true, collectedAt: now_iso(), overallStatus: overall_status(checks), checks, scopedFindings: checks, backgroundFindings: [],
      filters: { operationId, workflowId, threadId, turnId, actionId, commandId, sinceMinutes },
      paths: {
        codexHome: config.codex_home, sessionsDir: config.sessions_dir, archivedSessionsDir: config.archived_sessions_dir,
        codexStateDb: config.codex_state_db, codexLogsDb: config.codex_logs_db, kbHistoryProjectsRoot: config.kb_history_projects_root,
        mcpStateDb: config.state_db_path, mcpLog: log_path, codexBinaryPath: config.codex_binary_path, allowedRoots: config.allowed_roots,
      },
      config: {
        ...this.defaults(), defaultEffort: config.default_effort, approvalResponseTimeoutSeconds: config.approval_response_timeout_seconds,
        deepseekSummaryEnabled: config.deepseek_summary_enabled,
      },
      appServer: redact_payload(app),
      activeWork: redact_payload({
        pendingRequests: app.pendingRequests ?? 0, activeTurns: this.active_turns_snapshot(app),
        pendingInteractions: pending.length ? pending : app.pendingInteractions ?? [],
      }),
      pendingInteractions: pending,
      prematureTerminalOperations: redact_payload(premature.map(operation_summary_to_tool)),
      operationSummary: correlation.operation, operations: correlation.relatedOperations,
      workflowSummary: redact_payload(workflows.map(workflow_summary_to_tool)),
      workflowObservation, promptSubmissions: context.promptSubmissions.map(prompt_submission_summary_to_tool),
      correlation, progressJournal, timeline, diagnosisConfidence: diagnosis_confidence({ checks, correlation, timeline }),
      logPointers: { path: log_path, exists: existsSync(log_path), rotatedExisting: rotated_log_paths(log_path).filter(existsSync) },
      eventPointers: events, searchIndex: this.search_index_snapshot(), ...hook_fields(hook),
    };
    if (args.include_logs) result.logs = this.codex_get_diagnostic_logs({
      source: "all", workflow_id: workflowId, thread_id: threadId, turn_id: turnId, since_minutes: sinceMinutes, limit: log_limit,
      include_payload: false,
    });
    return this.ctx.finalize_public_result("codex_collect_diagnostics",
      this.ctx.attach_agent_guidance(result, { surface: "collect_diagnostics" }));
  }

  codex_get_diagnostic_logs(args: Payload): Payload {
    const { storage } = this.ctx;
    const source = String(args.source || "all");
    const workflowId = optional_string(args.workflow_id);
    const workflow = workflowId ? storage.get_workflow(workflowId) : null;
    if (workflow) this.ctx.workflows.require_binding(workflow);
    const threadId = optional_string(args.thread_id) || optional_string(workflow?.thread_id);
    const turnId = optional_string(args.turn_id) || optional_string(workflow?.execution_turn_id) || optional_string(workflow?.plan_turn_id);
    const limit = bounded_int(args.limit ?? 100, 1, 1000);
    const max_line_chars = bounded_int(args.max_line_chars ?? 4000, 200, 20000);
    const since = since_iso(bounded_int(args.since_minutes ?? 120, 1, 10080));
    const severity = optional_string(args.severity);
    const processGeneration = args.process_generation == null || args.process_generation === "" ? null
      : bounded_int(args.process_generation, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    // Unlike structured events, free-form process logs have no durable
    // project attribution. Redacting tokens alone cannot establish scope.
    const logs = !this.scope.bound && (source === "all" || source === "mcp_log")
      ? read_log_files(diagnostic_log_path(), { limit, severity, max_line_chars }) : [];
    const events = source === "all" || source === "app_server_events" ? this.scope.app_events({
      thread_id: threadId, turn_id: turnId, process_generation: processGeneration, since, limit,
    }).map(row => event_to_tool(row, { include_payload: args.include_payload === true, max_payload_chars: max_line_chars })) : [];
    return {
      ok: true, source, filters: { workflowId, threadId, turnId, processGeneration, severity }, redacted: true,
      logs, events, returnedLogCount: logs.length, returnedEventCount: events.length,
    };
  }

  codex_analyze_issue(args: Payload): Payload {
    const started = performance.now();
    const { operation_id, workflow_id, thread_id, turn_id, action_id, command_id } = args;
    const problem_text = optional_string(args.problem_text);
    const since_minutes = bounded_int(args.since_minutes ?? 120, 1, 10080);
    const event_limit = bounded_int(args.event_limit ?? 50, 1, 100);
    const scoped = !!(operation_id || workflow_id || thread_id || turn_id || action_id || command_id);
    const context = this.codex_collect_diagnostics({
      operation_id, workflow_id, thread_id, turn_id, action_id, command_id, since_minutes, event_limit,
      include_logs: false, timeline_limit: bounded_int(args.timeline_limit ?? 50, 1, 100),
    });
    const reconcile = context.checks.some((check: Payload) =>
      check.name === "terminal_reconcile_stuck" || check.details?.category === "terminal_reconcile_stuck");
    const logs = reconcile || performance.now() - started > 8000
      ? { ok: true, source: "skipped", logs: [], events: [], returnedLogCount: 0, returnedEventCount: 0 }
      : this.codex_get_diagnostic_logs({
        source: scoped ? "app_server_events" : "all", workflow_id: context.filters.workflowId || workflow_id,
        thread_id: context.filters.threadId || thread_id, turn_id: context.filters.turnId || turn_id,
        since_minutes: scoped ? Math.min(since_minutes, 60) : since_minutes, limit: event_limit,
        max_line_chars: 500, include_payload: false,
      });
    const analysis = analyze_context(problem_text, context, logs);
    const analysisElapsedMs = Math.trunc(performance.now() - started);
    const analysisTimedOut = analysisElapsedMs > 10_000;
    if (analysisTimedOut) analysis.analysisTimedOut = true;
    const evidenceTruncated = compact_analysis_evidence(analysis, args.include_evidence ?? true);
    const diagnosis_id = args.record ? new_id("diag_") : null;
    const created_at = now_iso();
    if (diagnosis_id) {
      const { storage, agent_safe_redactor } = this.ctx;
      // Log-derived summaries and the user's free-form description are not
      // part of the already redacted diagnostic snapshot.
      const summary = agent_safe_redactor.redact(analysis);
      const description = agent_safe_redactor.redact(redact_text(problem_text)) as string;
      storage.transaction(() => {
        storage.record_diagnostic_run({ diagnosis_id, problem_text: description, context, summary, created_at });
        for (const item of summary.findings) storage.record_diagnostic_finding({
          diagnosis_id, severity: String(item.severity || "info"), category: String(item.category || "unknown"),
          title: String(item.title || ""), evidence: Array.isArray(item.evidence) ? item.evidence : [],
          recommended_actions: Array.isArray(item.recommendedActions) ? item.recommendedActions : [], created_at,
        });
      });
    }
    const result = {
      ok: true, diagnosisId: diagnosis_id, diagnosisRecorded: !!diagnosis_id, createdAt: created_at,
      analysisElapsedMs, analysisTimedOut, analysisScope: scoped ? "scoped" : "global", evidenceTruncated, ...analysis,
    };
    return this.ctx.finalize_public_result("codex_analyze_issue", this.ctx.attach_agent_guidance(result, { surface: "analyze_issue" }));
  }
}
