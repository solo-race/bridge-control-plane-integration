import { randomUUID } from "node:crypto";
import { history_unavailable } from "./catalog.js";
import {
  bounded_int, canonical_json, isObject, json_loads_dict, new_id, now_iso, optional_string, required_string, type Payload,
} from "./common.js";
import { canonical_existing_path, is_allowed_path, project_id_for_path } from "./config.js";
import { invalid_argument, permission_denied, project_not_found, send_failed } from "./errors.js";
import {
  extract_review_thread_id, extract_review_turn_id, extract_thread_id, operation_request_from_row, pre_turn_rejection,
  review_target_from_args, review_target_label, review_turn_initial_status, turn_status_has_trusted_terminal_evidence,
} from "./operation_payloads.js";
import { OPERATION_TERMINAL_STATUSES, TURN_TERMINAL_STATUSES } from "./statuses.js";
import {
  DEFAULT_TOOL_START_TIMEOUT_SECONDS, record_applied_policy, runtime_policy, runtime_policy_public_fields, sandbox_policy,
} from "./tool_inputs.js";
import type { ToolService } from "./tools.js";
import { import_transcript_summary_to_tracking } from "./transcript_importer.js";
import {
  derive_review_workflow_phase, min_staleness, next_review_workflow_action, review_workflow_poll_seconds,
  workflow_event_to_tool, workflow_review_target,
} from "./workflow_payloads.js";
import {
  workflow_action_with_queue_pressure, workflow_operation_queue_state, type WorkflowStatusOptions,
} from "./workflow_service.js";

export class ReviewService {
  constructor(readonly ctx: ToolService) {}

  private review_policy(args: Payload, delivery: string): Payload {
    const { config } = this.ctx;
    const policy = runtime_policy(args, config);
    // review/start cannot set or attest permissions on the separate thread.
    // Never present the source thread's settings as the detached review's.
    if (delivery === "detached" && (policy.effectiveSandbox != null || policy.effectiveApprovalPolicy != null
      || config.allowed_sandboxes || config.allowed_approval_policies)) {
      throw permission_denied("Cannot verify permissions on a detached review. Use delivery=inline.");
    }
    return policy;
  }

  private update_operation_request_fields(operation_id: string, fields: Payload): void {
    const { storage } = this.ctx;
    const operation = storage.get_operation(operation_id);
    if (operation) {
      storage.update_operation(operation_id, {
        request_json: canonical_json({ ...operation_request_from_row(operation), ...fields }, true),
        updated_at: now_iso(),
      });
    }
  }

  require_source_binding(operation_id: string | null, thread_id: string, project_id: string, cwd: string): void {
    const { storage, catalog } = this.ctx;
    // A new review source has no tracked turn until review/start. On recovery
    // only paired acknowledgements on this operation and its workflow can
    // stand in for a tracked turn, never a source ID in the request alone.
    const row = operation_id ? storage.get_operation(operation_id) : null;
    if (row?.operation_type === "review_start" && row.chat_id === thread_id && !row.turn_id
      && row.project_id === project_id && row.cwd === cwd && row.workflow_id
      && !storage.get_latest_tracked_turn_for_thread(thread_id)) {
      const workflow = storage.get_workflow(row.workflow_id);
      if (workflow?.review_operation_id === operation_id && workflow.review_source_thread_id === thread_id
        && workflow.project_id === project_id && json_loads_dict(workflow.metadata_json).sourceThreadKnown === false) {
        catalog.require_recorded_project(project_id, cwd);
        return;
      }
    }
    catalog.require_bound_thread(thread_id, project_id, cwd);
  }

  async review_start_resolved({ args }: { args: Payload }): Promise<Payload> {
    const { storage, catalog, config, lifecycle } = this.ctx;
    const operation_id = required_string(args, "_operation_id");
    const workflow_id = optional_string(args.workflow_id);
    const timeout_seconds = bounded_int(args.timeout_seconds ?? DEFAULT_TOOL_START_TIMEOUT_SECONDS, 1, 7200);
    const requestedProject = optional_string(args.project_id);
    const project = requestedProject ? catalog.get_project(requestedProject) : null;
    const cwd = canonical_existing_path(args.cwd || args._resolved_project_path);
    if (!cwd || !is_allowed_path(cwd, config.allowed_roots)) {
      throw invalid_argument("Requested cwd is outside the allowlist.", { cwd: cwd || args.cwd });
    }
    const project_id = project?.project_id || requestedProject || project_id_for_path(cwd);
    const target = isObject(args._review_target) ? args._review_target : review_target_from_args(args);
    const delivery = optional_string(args._review_delivery) || optional_string(args.delivery) || "inline";
    if (!["inline", "detached"].includes(delivery)) throw invalid_argument("Unsupported review delivery.", { delivery });
    let source = optional_string(args._review_source_thread_id) || optional_string(args.thread_id);
    const model = optional_string(args.model);
    const policy = this.review_policy(args, delivery);
    const options = { model, approval_policy: policy.effectiveApprovalPolicy, sandbox_policy: sandbox_policy(policy.effectiveSandbox) };
    const signal = this.ctx.operation_tasks.get(operation_id)?.controller.signal;
    signal?.throwIfAborted();
    const client = await this.ctx.app();
    signal?.throwIfAborted();
    if (config.bound_projects !== null) {
      if (source) this.require_source_binding(operation_id, source, project_id, cwd);
      else catalog.require_recorded_project(project_id, cwd);
    }
    let generation = client.process_generation;
    if (source) lifecycle.assert_thread_lifecycle_safe(source);
    if (!source || delivery === "inline") {
      const resume = !!source;
      const starting = {
        status: "starting_thread", phase: "starting_thread", updated_at: now_iso(), app_server_generation: generation,
      };
      storage.transaction(() => {
        storage.update_dispatch(operation_id, this.ctx.worker_owner, { ...starting, project_id, cwd });
        if (workflow_id) storage.update_workflow(workflow_id, starting);
      });
      const thread = source ? await client.thread_resume(source, cwd, timeout_seconds, options)
        : await client.thread_start({ cwd, ...options, timeout_seconds });
      if (source && extract_thread_id(thread) !== source) throw permission_denied("thread/resume did not confirm the review source.");
      source = extract_thread_id(thread);
      if (!source) throw send_failed("thread/start did not return thread id for review workflow.");
      generation = thread._processGeneration || client.process_generation;
      const denial = delivery === "inline" ? record_applied_policy(policy, config, thread, resume ? "thread/resume" : "thread/start") : null;
      // Save a newly created source independently of review/start so a retry
      // before the review request does not create another source thread.
      await storage.persist_receipt(() => {
        const fields = {
          updated_at: now_iso(), app_server_generation: generation,
          ...(denial && { status: "failed", phase: "failed", last_error: denial.message, completed_at: now_iso(), next_attempt_at: null }),
        };
        this.update_operation_request_fields(operation_id, {
          _review_source_thread_id: source, thread_id: source, _review_source_known: true, _runtime_policy: policy,
        });
        storage.update_dispatch(operation_id, this.ctx.worker_owner, {
          chat_id: source, ...fields, ...(denial && pre_turn_rejection(denial)),
        });
        if (workflow_id) {
          storage.update_workflow(workflow_id, { review_source_thread_id: source, ...fields });
          if (!resume) storage.record_workflow_event(workflow_id, {
            event_type: "review_source_thread_started", message: "Source thread created for code review workflow.",
            details: { sourceThreadId: source }, created_at: fields.updated_at,
          });
        }
      });
      if (denial) throw denial;
      // Keep the acknowledged source for recovery, but don't start a review
      // if the worker stopped or the checkout changed during thread/start.
      signal?.throwIfAborted();
      if (config.bound_projects !== null) this.require_source_binding(operation_id, source, project_id, cwd);
    }

    lifecycle.assert_thread_lifecycle_safe(source);
    const response = await client.review_start({
      thread_id: source, target, delivery, timeout_seconds,
      before_write: (requestId, process_generation) => storage.transaction(() => {
        if (process_generation !== generation) throw send_failed("Review source generation changed before dispatch.");
        const updated_at = now_iso();
        storage.update_dispatch(operation_id, this.ctx.worker_owner, {
          status: "running", phase: "recovery_pending", updated_at, app_server_generation: generation,
          chat_id: source, project_id, cwd,
          execution_json: JSON.stringify({ requestId, stage: "starting_review", reason: "review_receipt_pending", reasonAt: updated_at }),
        });
        this.update_operation_request_fields(operation_id, {
          _review_start_attempted: true, _review_start_attempted_at: updated_at,
          _review_source_thread_id: source, _review_target: target, _review_delivery: delivery,
        });
        if (workflow_id) storage.update_workflow(workflow_id, {
          phase: "starting_review", status: "starting_review", updated_at, app_server_generation: generation,
          review_source_thread_id: source, review_target_json: canonical_json(target, true), review_delivery: delivery,
        });
      }),
    });
    return storage.persist_receipt(() => this.record_review_receipt(operation_id, response));
  }

  // A detached review need not run on the source thread. Publish its exact
  // receipt and workflow links atomically, including responses after timeout.
  record_review_receipt(operation_id: string, response: Payload): Payload {
    const { storage, app_server: client } = this.ctx;
    return storage.transaction(() => {
      const row = storage.get_operation(operation_id);
      if (!row || !client || row.operation_type !== "review_start" || row.phase !== "recovery_pending"
        || row.app_server_generation !== response._processGeneration
        || json_loads_dict(row.execution_json).requestId !== response._requestId) {
        throw send_failed("The review/start receipt no longer matches its operation.");
      }
      const { workflow_id, project_id, cwd, chat_id: source, app_server_generation: generation } = row;
      const { _review_target: target, _review_delivery: delivery, model, approval_policy } = operation_request_from_row(row);
      const thread_id = optional_string(extract_review_thread_id(response)) || (delivery === "inline" ? source : null);
      // Only the inline source carries an applied permission receipt. A
      // different thread is not an ACK, nor evidence that dispatch failed.
      if (delivery === "inline" && thread_id !== source) {
        throw send_failed("review/start did not confirm the inline review source.");
      }
      if (!thread_id || (delivery === "detached" && thread_id === source)) {
        throw send_failed("review/start did not identify the detached review thread.");
      }
      const turn_id = extract_review_turn_id(response);
      if (!turn_id) throw send_failed("review/start did not return review turn id.");
      const ids = { sourceThreadId: source, reviewThreadId: thread_id, reviewTurnId: turn_id };
      const result = {
        ok: true, accepted: true, operationType: "review_start", workflowId: workflow_id,
        chat_id: thread_id, chatId: thread_id, thread_id, threadId: thread_id, turn_id, turnId: turn_id,
        project_id, projectId: project_id, ...ids, reviewTarget: target, reviewDelivery: delivery,
        reviewState: { accepted: true, ...ids, target, delivery }, status: "running", phase: "reviewing",
        appServerGeneration: generation, pollRecommended: true, nextRecommendedAction: "wait_review",
        recommendedPollAfterSeconds: 15,
      };
      const now = now_iso();
      const fields = { thread_id, last_error: null, updated_at: now, app_server_generation: generation };
      storage.update_operation(operation_id, {
        ...fields, execution_json: null, status: "running", phase: "running", chat_id: thread_id, turn_id, project_id, cwd, workflow_id,
        result_json: JSON.stringify({ ...result, appServerResult: response }), next_attempt_at: null,
      });
      if (workflow_id) {
        storage.update_workflow(workflow_id, {
          ...fields, current_operation_id: operation_id, review_operation_id: operation_id, review_source_thread_id: source,
          review_thread_id: thread_id, review_turn_id: turn_id, phase: "reviewing", status: "reviewing",
        });
        storage.record_workflow_event(workflow_id, {
          event_type: "review_started", message: "Code review turn started.", details: ids, created_at: now,
        });
      }
      const turn = response.reviewTurn || response.review_turn || response.review?.turn || response.turn;
      client.register_start({
        turn_id, thread_id, chat_id: thread_id, project_id, project_path: cwd,
        started_at: now, user_message: review_target_label(target), model, permission_mode: approval_policy,
        request_id: String(response._requestId), process_generation: generation,
      }, turn && { ...turn, status: review_turn_initial_status(turn) });
      return result;
    });
  }

  codex_start_review_workflow(args: Payload): Payload {
    const { catalog, config, storage, workflows, operations, lifecycle } = this.ctx;
    const client_request_id = optional_string(args.client_request_id);
    const statusOptions = {
      last_messages: 10, message_max_chars: bounded_int(args.first_message_max_chars ?? 8000, 500, 200000),
      include_events: true,
    };
    const replay = (workflow: Payload) => {
      workflows.require_replay_permissions(workflow, workflow.review_operation_id, args);
      return { ...workflows.workflow_status_payload(workflow, statusOptions), idempotent: true, idempotencyScope: "start" };
    };
    const existing = client_request_id && storage.get_workflow_by_client_request_id(client_request_id);
    if (existing) return replay(existing);

    const target = review_target_from_args(args);
    const source = optional_string(args.thread_id);
    let project_id = optional_string(args.project_id);
    let cwd: string;
    if (config.bound_projects !== null) {
      const project = source ? catalog.require_bound_thread(source, project_id, args.cwd)
        : catalog.require_bound_project(project_id, args.cwd);
      project_id = project.project_id;
      cwd = project.path;
      if (source) lifecycle.assert_thread_lifecycle_safe(source);
    } else if (source) {
      const context = lifecycle.resolve_lifecycle_thread_context({ thread_id: source, project_id });
      lifecycle.assert_thread_lifecycle_safe(source);
      project_id = optional_string(context.projectId) || project_id;
      cwd = canonical_existing_path(args.cwd || context.projectPath);
    } else if (project_id) {
      const project = catalog.get_project(project_id);
      if (!project) throw project_not_found(project_id);
      project_id = project.project_id;
      cwd = canonical_existing_path(args.cwd || project.path);
    } else {
      cwd = canonical_existing_path(required_string(args, "cwd"));
    }
    if (!cwd && !source) throw invalid_argument("Review workflow requires thread_id or resolvable project_id/cwd.");
    if (!cwd || !is_allowed_path(cwd, config.allowed_roots)) {
      throw invalid_argument("Requested cwd is outside the allowlist.", { cwd: cwd || args.cwd });
    }
    project_id ||= project_id_for_path(cwd);
    const delivery = optional_string(args.delivery) || (source ? "detached" : "inline");
    if (!["inline", "detached"].includes(delivery)) throw invalid_argument("Unsupported review delivery.", { delivery });
    const policy = this.review_policy(args, delivery);
    const workflow_id = new_id("wf_");
    const operation_id = randomUUID();
    const now = now_iso();
    const request = {
      operation_type: "review_start", workflow_id, project_id, thread_id: source, cwd, target_type: args.target_type,
      base_branch: optional_string(args.base_branch), commit_sha: optional_string(args.commit_sha),
      commit_title: optional_string(args.commit_title), instructions: optional_string(args.instructions),
      delivery, model: optional_string(args.model),
      sandbox: policy.effectiveSandbox, approval_policy: policy.effectiveApprovalPolicy, _runtime_policy: policy,
      timeout_seconds: args.timeout_seconds ?? DEFAULT_TOOL_START_TIMEOUT_SECONDS, _operation_id: operation_id,
      _review_target: target, _review_delivery: delivery, _review_source_thread_id: source,
      _review_source_known: !!source, _resolved_project_path: cwd,
    };
    const queued = { phase: "queued", status: "queued", created_at: now, updated_at: now, project_id, workflow_id };
    // Queue, workflow and scheduling are one durable unit; a competing client
    // must not see or dispatch an unlinked review.
    const concurrent = storage.transaction(() => {
      const other = client_request_id && storage.get_workflow_by_client_request_id(client_request_id);
      if (other) return other;
      if (!storage.create_operation({
        ...queued, operation_id, client_request_id: "workflow:" + workflow_id + ":review",
        operation_type: "review_start", chat_id: source, request_json: canonical_json(request, true), cwd,
        submitter_config_fingerprint: this.ctx.config_fingerprint,
      })) throw send_failed("Could not queue the review operation.");
      storage.create_workflow({
        ...queued, workflow_kind: "code_review", client_request_id, current_operation_id: operation_id,
        review_operation_id: operation_id, review_source_thread_id: source, review_target_json: canonical_json(target, true),
        review_delivery: delivery, thread_id: "", plan_turn_id: "",
        metadata_json: JSON.stringify({ startClientRequestId: client_request_id, sourceThreadKnown: !!source }),
      });
      storage.record_workflow_event(workflow_id, {
        event_type: "review_workflow_started", message: "Code review workflow queued.",
        details: { reviewOperationId: operation_id, delivery, target }, created_at: now,
      });
      operations.ensure_operation_scheduling(storage.get_operation(operation_id)!, {
        queued_reason: this.ctx.can_schedule_inline() ? null : "waiting_for_worker",
      });
      return null;
    });
    if (concurrent) return replay(concurrent);
    const operation = storage.get_operation(operation_id)!;
    operations.schedule_operation_if_needed(operation);
    const status = workflows.workflow_status_payload(storage.get_workflow(workflow_id)!, statusOptions);
    status.reviewStartOperation = operations.operation_status_payload(operation, { last_messages: 10, message_max_chars: 8000 });
    status.idempotent = false;
    return status;
  }

  private sync_review_workflow_state(workflow: Payload): Payload {
    const { storage, operations } = this.ctx;
    const operationId = optional_string(workflow.review_operation_id) || optional_string(workflow.current_operation_id);
    const operation = operationId && storage.get_operation(operationId);
    if (!operation) return workflow;
    operations.schedule_operation_if_needed(operation);
    const request = operation_request_from_row(operation);
    const updates: Payload = {};
    const sync = (field: string, value: string | null) => {
      if (value && value !== optional_string(workflow[field])) updates[field] = value;
    };
    sync("review_operation_id", operationId);
    sync("current_operation_id", operationId);
    sync("review_source_thread_id", optional_string(request._review_source_thread_id) || optional_string(request.thread_id));
    sync("review_thread_id", optional_string(operation.thread_id));
    if (updates.review_thread_id) updates.thread_id = updates.review_thread_id;
    sync("review_turn_id", optional_string(operation.turn_id));
    if (isObject(request._review_target) && !optional_string(workflow.review_target_json)) {
      updates.review_target_json = canonical_json(request._review_target, true);
    }
    sync("review_delivery", optional_string(request._review_delivery) || optional_string(request.delivery));
    if (!Object.keys(updates).length) return workflow;
    storage.update_workflow(workflow.workflow_id, { ...updates, updated_at: now_iso() });
    return storage.get_workflow(workflow.workflow_id) ?? workflow;
  }

  review_workflow_status_payload(workflow: Payload, {
    last_messages, message_max_chars, include_events, read_only = false,
  }: WorkflowStatusOptions): Payload {
    const { storage, operations, workflows, lifecycle } = this.ctx;
    if (!read_only) workflow = this.sync_review_workflow_state(workflow);
    const { workflow_id, project_id } = workflow;
    const operationId = optional_string(workflow.review_operation_id) || optional_string(workflow.current_operation_id);
    const row = operationId ? storage.get_operation(operationId) : null;
    const limits = { last_messages, message_max_chars };
    let operation = row ? operations.operation_status_payload(row, limits) : null;
    workflow = storage.get_workflow(workflow_id) ?? workflow;
    const sourceId = optional_string(workflow.review_source_thread_id);
    const threadId = optional_string(workflow.review_thread_id) || optional_string(workflow.thread_id) || optional_string(operation?.threadId);
    const turnId = optional_string(workflow.review_turn_id) || optional_string(operation?.turnId);
    let turn = turnId ? workflows.turn_status_or_none(turnId, threadId, limits) : null;
    const pendingThread = threadId || sourceId;
    const pending = pendingThread ? lifecycle.pending_interactions_for_context({
      thread_id: pendingThread, turn_id: turnId, status: "pending", limit: 20,
    }) : [];
    if (threadId && turnId && !pending.length && turn?.executionObservation?.state !== "current"
      && !turn_status_has_trusted_terminal_evidence(turn)
      && !OPERATION_TERMINAL_STATUSES.has(operation?.status) && this.recover_review_turn_from_history(threadId, turnId)) {
      // Reconcile the acknowledged attempt via normal operation handling.
      // Text that looks like a review report is never completion evidence.
      turn = workflows.turn_status_or_none(turnId, threadId, limits);
      if (row) operation = operations.operation_status_payload(row, limits);
    }
    const [phase, status, lastError] = derive_review_workflow_phase(workflow, {
      review_turn: turn, review_operation: operation, pending_interactions: pending,
    });
    const report = phase === "completed"
      ? workflows.settled_workflow_report(workflow, turn, { message_max_chars, read_only, review: true }) : null;
    if (report) workflow = storage.get_workflow(workflow_id) ?? workflow;
    const now = now_iso();
    const terminal = OPERATION_TERMINAL_STATUSES.has(status);
    const completedAt = workflow.completed_at
      || (terminal ? operation?.completedAt || turn?.completedAt || (read_only ? null : now) : null);
    const generation = this.ctx.app_server?.process_generation ?? workflow.app_server_generation;
    if (!read_only && (phase !== workflow.phase || status !== workflow.status || lastError !== workflow.last_error)) {
      storage.update_workflow(workflow_id, {
        phase, status, last_error: lastError, updated_at: now, completed_at: completedAt,
        current_operation_id: operationId, app_server_generation: generation,
      });
      storage.record_workflow_event(workflow_id, {
        event_type: "review_workflow_status_changed", message: "Review workflow moved to " + phase + ".",
        details: { phase, status, lastError }, created_at: now,
      });
      workflow = storage.get_workflow(workflow_id) ?? workflow;
    }
    const queue = workflow_operation_queue_state(operation);
    const action = next_review_workflow_action(phase, status, { has_report: !!report });
    const result: Payload = {
      ok: true, workflow_id, workflowId: workflow_id, workflow_kind: "code_review", workflowKind: "code_review",
      project_id, projectId: project_id, thread_id: threadId, threadId, review_source_thread_id: sourceId, reviewSourceThreadId: sourceId,
      review_thread_id: threadId, reviewThreadId: threadId, review_turn_id: turnId, reviewTurnId: turnId,
      current_operation_id: operationId, currentOperationId: operationId, review_operation_id: operationId, reviewOperationId: operationId,
      plan_operation_id: null, planOperationId: null, execution_operation_id: null, executionOperationId: null,
      phase, status, lastError, createdAt: workflow.created_at, updatedAt: workflow.updated_at, completedAt,
      clientRequestId: workflow.client_request_id, latestReportHash: report?.hash ?? null,
      reviewTarget: workflow_review_target(workflow), reviewDelivery: workflow.review_delivery,
      reviewOperation: operation, workflowOperationQueueState: queue, reviewTurn: turn,
      ...runtime_policy_public_fields(operation?.runtimePolicy),
      planOperation: null, executionOperation: null, planTurn: null, executionTurn: null, plans: [], latestPlan: null,
      finalReport: report?.payload ?? null, threadGoal: workflows.workflow_goal_status(workflow), pendingInteractions: pending,
      nextRecommendedAction: workflow_action_with_queue_pressure(action, queue),
      recommendedPollAfterSeconds: review_workflow_poll_seconds(phase, status), pollRecommended: !terminal,
      appServerGeneration: generation, source: ["live", "hook_history"].includes(turn?.source) ? turn?.source : "storage",
      stalenessSeconds: min_staleness([workflow.updated_at, turn?.updatedAt || turn?.updated_at, operation?.updatedAt]),
    };
    if (include_events) result.events = storage.list_workflow_events(workflow_id).map(workflow_event_to_tool);
    return this.ctx.attach_agent_guidance(result, { surface: "workflow_status" });
  }

  recover_review_turn_from_history(thread_id: string, turn_id: string): boolean {
    const { app_server, catalog, chats, storage } = this.ctx;
    if (app_server?.running) return false;
    let loaded;
    try {
      catalog.refresh();
      const chat = catalog.get_chat(thread_id);
      if (!chat) return false;
      loaded = chats.load_chat_summary(chat, { archived: chat.archived });
    } catch (error) {
      if (!history_unavailable(error)) throw error;
      return false;
    }
    const [summary, source] = loaded;
    if (source.source !== "transcript" || summary.thread_id !== thread_id) return false;
    const turn = summary.turns[turn_id];
    if (!turn?.completed_at || !TURN_TERMINAL_STATUSES.has(turn.status)) return false;
    const attempt = { ...summary, turns: { [turn_id]: turn } };
    return !!import_transcript_summary_to_tracking(storage, attempt).turnsImported;
  }
}
