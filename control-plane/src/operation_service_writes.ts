import { bounded_int, canonical_json, isObject, now_iso, optional_string, required_string, type Payload } from "./common.js";
import { canonical_existing_path, is_allowed_path, path_key, project_id_for_path } from "./config.js";
import { redact_payload, redact_text } from "./diagnostics.js";
import { busy, CodexMcpError, invalid_argument, permission_denied, project_not_found, send_failed, thread_not_found } from "./errors.js";
import { worker_event } from "./logging_utils.js";
import { extract_thread_id, extract_turn_id, operation_request_from_row, pre_turn_rejection } from "./operation_payloads.js";
import { dedup_metadata_for_result } from "./operation_service_prompts.js";
import {
  collaboration_mode, DEFAULT_TOOL_START_TIMEOUT_SECONDS, record_applied_policy, runtime_policy,
  runtime_policy_public_fields, sandbox_policy, turn_start_input_items, UI_RELOAD_NOTE, validate_fork_config, validate_output_schema,
} from "./tool_inputs.js";
import type { ToolService } from "./tools.js";

interface TurnTarget {
  project_id: string | null;
  cwd: string;
  chat_id: string | null;
  thread_id: string | null;
}

function timeout(args: Payload): number {
  return bounded_int(args.timeout_seconds === undefined ? DEFAULT_TOOL_START_TIMEOUT_SECONDS : args.timeout_seconds, 1, 7200);
}

function preview_limit(args: Payload): number {
  return bounded_int(args.first_message_max_chars === undefined ? 8000 : args.first_message_max_chars, 500, 200000);
}

function fork_state(args: Payload, thread_id: string | null, attempted_at: string | null): Payload {
  return {
    accepted: !!thread_id, sourceThreadId: args.source_thread_id || args._fork_source_thread_id || null,
    forkedThreadId: thread_id, hasInitialMessage: !!optional_string(args.message), cwd: args.cwd ?? null,
    model: optional_string(args.model), ephemeral: !!args.ephemeral, turnId: null,
    startAttempted: !!attempted_at, startAttemptedAt: attempted_at, ambiguous: false,
  };
}

/** Codex writes shared by direct compatibility tools and the durable dispatcher. */
export class OperationWrites {
  constructor(readonly ctx: ToolService) {}

  private signal(args: Payload): AbortSignal | undefined {
    return this.ctx.operation_tasks.get(args._operation_id)?.controller.signal;
  }

  private policy_receipt(operation_id: string, policy: Payload, denial: CodexMcpError | null) {
    const request = operation_request_from_row(this.ctx.storage.get_operation(operation_id)!);
    return {
      request_json: canonical_json({ ...request, _runtime_policy: policy }, true),
      ...(denial && {
        status: "failed", phase: "failed", last_error: denial.message, completed_at: now_iso(), next_attempt_at: null,
        ...pre_turn_rejection(denial),
      }),
    };
  }

  async codex_send_message(args: Payload): Promise<Payload> {
    const { catalog, config, operations } = this.ctx;
    let chat_id = required_string(args, "chat_id");
    const message = required_string(args, "message");
    let thread_id = optional_string(args._resolved_thread_id);
    let cwd = optional_string(args._resolved_project_path);
    let project_id = optional_string(args.project_id);
    if (thread_id && cwd) {
      if (config.bound_projects !== null && thread_id !== chat_id) throw invalid_argument("The resolved thread does not match chat_id.");
      return this.issue_turn({ chat_id, thread_id, project_id, cwd }, message, args);
    }
    let status = "unknown", confidence = "storage";
    if (config.bound_projects !== null) {
      const project = catalog.require_bound_thread(chat_id, args.project_id, args.cwd);
      thread_id = chat_id;
      project_id = project.project_id;
      cwd = project.path;
    } else {
      const chat = catalog.get_chat(chat_id, project_id);
      if (chat) {
        chat_id = chat.chat_id;
        thread_id = chat.thread_id;
        project_id = chat.project_id;
        cwd = canonical_existing_path(chat.project_path);
        [status, confidence] = catalog.infer_chat_status(chat);
      } else {
        const known = operations.targets.resolve_known_thread_context(chat_id, project_id);
        if (!known) throw thread_not_found(chat_id);
        chat_id = known.chatId;
        thread_id = known.threadId;
        project_id = optional_string(known.projectId);
        cwd = canonical_existing_path(known.projectPath);
        status = optional_string(known.status) || "unknown";
      }
    }
    if (!cwd || !is_allowed_path(cwd, config.allowed_roots)) {
      throw invalid_argument("Chat project path is outside the allowlist.", { project_path: cwd });
    }
    if (!thread_id) throw thread_not_found(chat_id);
    if (["running", "waiting_for_approval", "waiting_for_user", "waiting_for_user_input"].includes(status) && confidence !== "low") {
      throw busy(thread_id, status);
    }
    return this.prepare_turn({ chat_id, thread_id, project_id, cwd }, message, args);
  }

  async codex_start_chat(args: Payload): Promise<Payload> {
    const { catalog, config } = this.ctx;
    const project_id = required_string(args, "project_id");
    const message = required_string(args, "message");
    const project = config.bound_projects !== null ? catalog.require_bound_project(project_id, args.cwd) : catalog.get_project(project_id);
    if (!project) throw project_not_found(project_id);
    const cwd = canonical_existing_path(args.cwd || project.path);
    if (!cwd || !is_allowed_path(cwd, config.allowed_roots)) throw invalid_argument("Requested cwd is outside the allowlist.", { cwd });
    return this.prepare_turn({ project_id: project.project_id, cwd, chat_id: null, thread_id: null }, message, args);
  }

  private async prepare_turn(target: TurnTarget, message: string, args: Payload): Promise<Payload> {
    if (!args._skip_prompt_dedup && !optional_string(args._prompt_submission_id)) {
      const timeout_seconds = timeout(args), message_max_chars = preview_limit(args);
      const { prompts } = this.ctx.operations;
      const { chat_id, thread_id, cwd, project_id } = target;
      const operation_type = String(args._prompt_dedup_operation_type || (thread_id ? "send_message" : "start_chat"));
      const dedup = this.ctx.storage.transaction(() => prompts.prepare_prompt_submission({
        project_id, project_path_key: path_key(cwd), operation_type, message,
        dedup_basis: String(args._prompt_dedup_basis || prompts.prompt_dedup_basis(operation_type, message)),
        chat_id, thread_id, workflow_id: thread_id ? optional_string(args.workflow_id) : null,
      }));
      args = { ...args, _prompt_submission_id: dedup.promptSubmissionId };
      if (dedup.action === "continue_existing_chat") {
        const thread_id = optional_string(dedup.existingThreadId);
        if (!thread_id) throw send_failed("Prompt duplicate has no resumable thread.", { duplicateOfSubmissionId: dedup.duplicateOfSubmissionId });
        args._dedup_metadata = dedup;
        target = { ...target, thread_id, chat_id: optional_string(dedup.existingChatId) || thread_id };
      }
      try {
        return await this.issue_turn(target, message, args, timeout_seconds, message_max_chars);
      } catch (error) {
        // Direct writes have no durable dispatcher to release their prompt
        // guard if validation or app-server startup fails before thread setup.
        const id = dedup.promptSubmissionId;
        if (this.ctx.storage.get_prompt_submission(id)?.status === "queued") {
          this.ctx.storage.update_prompt_submission(id, { status: "failed", updated_at: now_iso() });
        }
        throw error;
      }
    }
    return this.issue_turn(target, message, args);
  }

  private async issue_turn(
    target: TurnTarget, message: string, args: Payload, timeout_seconds = timeout(args), message_max_chars = preview_limit(args),
  ): Promise<Payload> {
    const { catalog, storage, config, operations } = this.ctx;
    const operation_id = optional_string(args._operation_id), prompt_id = optional_string(args._prompt_submission_id);
    const resume = !!target.thread_id;
    let { chat_id, thread_id, cwd, project_id } = target;
    if (thread_id) {
      if (config.bound_projects !== null) {
        const project = catalog.require_bound_thread(thread_id, project_id, cwd);
        if (args.cwd != null) catalog.require_bound_project(project.project_id, args.cwd);
        project_id = project.project_id;
        cwd = project.path;
      }
      const active = operations.targets.active_turn_for_thread(thread_id);
      if (active) throw busy(thread_id, active.status || "running");
      if (storage.get(`SELECT 1 FROM codex_operations WHERE thread_id = ? AND status = 'running'
          AND phase = 'recovery_pending' AND turn_id IS NULL`, [thread_id])) throw busy(thread_id, "recovery_pending");
    }
    const policy = runtime_policy(args, config);
    const approval_policy = policy.effectiveApprovalPolicy, sandbox = sandbox_policy(policy.effectiveSandbox);
    const model = optional_string(args.model), reasoning_effort = optional_string(args.reasoning_effort);
    const mode = collaboration_mode(args.collaboration_mode, { model, reasoning_effort, config });
    const start = { cwd, approval_policy, sandbox_policy: sandbox, model, timeout_seconds };
    const signal = this.signal(args);
    signal?.throwIfAborted();
    const client = await this.ctx.app();
    let result: Payload, turn_id: string | null;
    try {
      signal?.throwIfAborted();
      if (operation_id && storage.get_operation(operation_id)?.lease_owner !== this.ctx.worker_owner) {
        throw send_failed("Lost the operation lease before thread setup.");
      }
      let thread: Payload;
      if (thread_id) {
        if (prompt_id && !operation_id) storage.update_prompt_submission(prompt_id, {
          status: "starting_turn", chat_id, thread_id, project_id, updated_at: now_iso(),
        });
        thread = await client.thread_resume(thread_id, cwd, timeout_seconds, { model, reasoning_effort, approval_policy, sandbox_policy: sandbox });
        if (extract_thread_id(thread) !== thread_id) throw permission_denied("thread/resume did not confirm the requested thread.");
      } else {
        if (prompt_id && !operation_id) storage.update_prompt_submission(prompt_id, { status: "starting_thread", project_id, updated_at: now_iso() });
        thread = await client.thread_start({ ...start, reasoning_effort });
        thread_id = extract_thread_id(thread);
        if (!thread_id) throw send_failed("thread/start did not return thread id");
        chat_id = thread_id;
      }
      // Persist the created thread before naming it or sending any input. A
      // retry after this point must resume this thread, not create another.
      const generation = thread._processGeneration ?? client.process_generation;
      const denial = record_applied_policy(policy, config, thread, resume ? "thread/resume" : "thread/start");
      await storage.persist_receipt(() => {
        const starting = { status: denial ? "failed" : "starting_turn", chat_id, thread_id, project_id, updated_at: now_iso() };
        if (operation_id) storage.update_dispatch(operation_id, this.ctx.worker_owner, {
          ...starting, phase: "starting_turn", cwd, app_server_generation: generation,
          ...this.policy_receipt(operation_id, policy, denial),
        });
        if (prompt_id) storage.update_prompt_submission(prompt_id, starting);
      });
      if (denial) throw denial;
      signal?.throwIfAborted();
      if (!client.running || generation !== client.process_generation) throw send_failed("The thread owner is no longer running.");
      if (!resume && args.title) await client.thread_name_set(thread_id, String(args.title));
      signal?.throwIfAborted();
      // A checkout can be replaced while the runtime is setting up the thread.
      if (config.bound_projects !== null) {
        catalog.require_recorded_project(project_id, cwd);
        if (resume) catalog.require_bound_thread(thread_id, project_id, cwd);
      }
      result = await client.turn_start({
        // Reuse the server's verified policy, not a type-only replacement
        // that could drop its workspace or network restrictions.
        ...start, sandbox_policy: sandbox ? thread.sandbox : null, thread_id,
        input_items: turn_start_input_items(message, args), effort: reasoning_effort || config.default_effort,
        summary: config.default_summary, collaboration_mode: mode, output_schema: isObject(args._output_schema) ? args._output_schema : null,
        chat_id, project_id, project_path: cwd,
        before_write: operation_id ? (requestId, generation) => {
          // From this instruction on, a crash cannot tell us whether the
          // runtime accepted the prompt. Make the row non-startable first.
          const at = now_iso();
          const attempt = storage.run(`UPDATE codex_operations SET status = 'running', phase = 'recovery_pending',
            execution_json = ?, updated_at = ? WHERE operation_id = ? AND lease_owner = ?
            AND status = 'starting_turn' AND thread_id = ? AND turn_id IS NULL AND app_server_generation = ?`,
          [JSON.stringify({ requestId, stage: "starting_turn", reason: "turn_receipt_pending", reasonAt: at }),
            at, operation_id, this.ctx.worker_owner, thread_id, generation]);
          if (!attempt.changes) throw send_failed("Lost the operation lease before turn/start.");
        } : undefined,
        on_registered: (turn_id, generation) => {
          const updated_at = now_iso();
          if (operation_id) {
            const bound = storage.run(`UPDATE codex_operations SET turn_id = ?, phase = 'running', updated_at = ?,
              last_error = NULL, next_attempt_at = NULL, execution_json = NULL
              WHERE operation_id = ? AND status = 'running' AND phase = 'recovery_pending'
                AND thread_id = ? AND app_server_generation = ? AND turn_id IS NULL AND lease_owner = ?`,
            [turn_id, updated_at, operation_id, thread_id, generation, this.ctx.worker_owner]);
            if (!bound.changes) throw send_failed("The turn/start receipt no longer matches its operation.");
          }
          if (prompt_id) storage.update_prompt_submission(prompt_id, {
            status: "running", chat_id, thread_id, turn_id, project_id, updated_at,
          });
        },
      });
      turn_id = extract_turn_id(result);
      if (!turn_id) throw send_failed("turn/start did not return turn id");
    } catch (error) {
      if (prompt_id && !operation_id) storage.update_prompt_submission(prompt_id, { status: "failed", updated_at: now_iso() });
      throw error;
    }
    const status = client.tracker.get_turn_status(turn_id, { last_messages: 10, message_max_chars });
    return {
      ok: true, chat_id, chatId: chat_id, thread_id, threadId: thread_id, project_id, projectId: project_id,
      accepted: true, turn_id, turnId: turn_id, status: status?.status ?? "running",
      // Compatibility ACK only. Direct writes never wait for a first message.
      first_message: null, firstMessage: { role: null, text: null, createdAt: null, truncated: false, observed: false, timedOut: false },
      first_message_observed: false, first_message_timed_out: false, first_message_truncated: false,
      latestMessages: status?.latestMessages ?? [], pollRecommended: true, recommendedPollAfterSeconds: 5,
      effectiveApprovalPolicy: approval_policy, effectiveSandboxPolicy: sandbox, effectiveCollaborationMode: mode,
      effectiveCwd: cwd, effectiveModel: resume ? null : model, processGeneration: status?.processGeneration ?? null,
      appServerGeneration: status?.processGeneration ?? null,
      started_at: status?.started_at ?? null, startedAt: status?.started_at ?? null,
      updated_at: status?.updated_at ?? null, updatedAt: status?.updated_at ?? null,
      ...(resume ? { note: UI_RELOAD_NOTE } : {}),
      ...(isObject(args._input_item_state) ? { inputItemState: { ...args._input_item_state } } : {}),
      ...runtime_policy_public_fields(policy),
      ...dedup_metadata_for_result(isObject(args._dedup_metadata) ? args._dedup_metadata : null),
    };
  }

  async codex_execute_plan(args: Payload): Promise<Payload> {
    const { storage, workflows, catalog, operations } = this.ctx;
    const workflow_id = optional_string(args.workflow_id);
    if (workflow_id && !args._operation_id && !args._skip_prompt_dedup && !args.force) return workflows.codex_approve_plan(args);
    const [schema, schema_state] = validate_output_schema(args.output_schema);
    const workflow = workflow_id ? storage.get_workflow(workflow_id) : null;
    const options = { last_messages: 10, message_max_chars: preview_limit(args), include_events: true };
    const message = args.message == null || args.message === "" ? "Implement the plan." : String(args.message);
    const payload: Payload = {
      ...args, message, collaboration_mode: "default", _prompt_dedup_operation_type: "execute_plan",
      _prompt_dedup_basis: operations.prompts.prompt_dedup_basis("execute_plan", message, workflow),
    };
    if (workflow_id) {
      if (!workflow) throw invalid_argument("Codex workflow was not found.", { workflow_id });
      if (optional_string(workflow.execution_turn_id)) {
        workflows.require_replay_permissions(workflow, workflow.execution_operation_id, args._runtime_policy
          ? { sandbox: args._runtime_policy.requestedSandbox, approval_policy: args._runtime_policy.requestedApprovalPolicy } : args);
        return { ...workflows.workflow_status_payload(workflow, options), idempotent: true, idempotencyScope: "execute" };
      }
      const plan = storage.get_latest_plan_for_turn(String(workflow.plan_turn_id));
      if (!args.force && (plan?.status !== "completed" || !optional_string(plan.text))) {
        throw invalid_argument("Workflow has no completed Plan Mode plan item yet.", { workflow_id, plan_turn_id: workflow.plan_turn_id });
      }
      payload.chat_id = workflow.thread_id;
      payload.project_id = workflow.project_id;
      const project = catalog.get_project(String(workflow.project_id || ""));
      const path = project ? canonical_existing_path(project.path) : null;
      if (optional_string(workflow.thread_id) && path) {
        payload._resolved_thread_id = workflow.thread_id;
        payload._resolved_project_path = path;
      }
    } else if (!optional_string(payload.chat_id)) throw invalid_argument("codex_execute_plan requires workflow_id or chat_id");
    if (schema && schema_state) Object.assign(payload, {
      _output_schema: schema, _output_schema_state: schema_state, output_schema_hash: schema_state.schemaHash,
    });
    for (const key of ["output_schema", "workflow_id", "client_request_id", "force"]) delete payload[key];
    const result = await this.codex_send_message(payload);
    result.plan_execution = result.planExecution = true;
    if (workflow && workflow_id) {
      const execution_turn_id = String(result.turnId || "");
      const now = now_iso();
      storage.update_workflow(workflow_id, {
        execution_client_request_id: optional_string(args.client_request_id) ?? workflow.execution_client_request_id,
        execution_turn_id: execution_turn_id || null,
        phase: "executing", status: "executing", last_error: null, updated_at: now,
        app_server_generation: result.processGeneration || this.ctx.app_server?.process_generation || workflow.app_server_generation,
      });
      storage.record_workflow_event(workflow_id, {
        event_type: "plan_execution_started", message: "Plan execution turn started.", details: { executionTurnId: execution_turn_id },
        created_at: now,
      });
      result.workflow = workflows.workflow_status_payload(storage.get_workflow(workflow_id) || workflow, options);
      result.workflow_id = result.workflowId = workflow_id;
    }
    return result;
  }

  async steer_turn_resolved(args: Payload): Promise<Payload> {
    const thread_id = required_string(args, "thread_id"), expected_turn_id = required_string(args, "expected_turn_id");
    const operation_id = optional_string(args._operation_id);
    const client_user_message_id = optional_string(args._client_user_message_id) || (operation_id ? "mcp-steer:" + operation_id : null);
    const { storage, operations } = this.ctx;
    operations.targets.validate_steer_target(thread_id, expected_turn_id);
    const client = await this.ctx.app();
    this.signal(args)?.throwIfAborted();
    const target = operations.targets.validate_steer_target(thread_id, expected_turn_id);
    if ((args._steer_target_generation != null && args._steer_target_generation !== target.process_generation)
      || (target.process_generation != null && target.process_generation !== client.process_generation)) {
      throw invalid_argument("The steer target belongs to another app-server generation.");
    }
    const dispatchingAt = now_iso();
    if (operation_id) storage.update_dispatch(operation_id, this.ctx.worker_owner, {
      status: "starting_turn", phase: "starting_turn", chat_id: thread_id, thread_id, turn_id: expected_turn_id,
      updated_at: dispatchingAt, app_server_generation: client.process_generation,
      request_json: canonical_json({ ...operation_request_from_row(storage.get_operation(operation_id)!),
        _steer_dispatching_at: dispatchingAt }, true),
    });
    const result = await client.turn_steer({
      thread_id, expected_turn_id, input_items: [{ type: "text", text: String(args.message || "") }],
      client_user_message_id, timeout_seconds: timeout(args),
      // A successful pipe write is independent of the RPC reply. Never put
      // either the reservation or the write alone in result_json: recovery
      // treats that column as the durable turn/steer acknowledgement.
      on_sent: operation_id ? () => {
        const at = now_iso();
        void storage.persist_receipt(() => storage.run(`UPDATE codex_operations
          SET request_json = json_set(request_json, '$._steer_sent_at', ?)
          WHERE operation_id = ? AND request_json ->> '_steer_dispatching_at' = ?`, [at, operation_id, dispatchingAt]))
          .catch(error => worker_event("steer_receipt_failed", { operation_id }, error));
      } : undefined,
    });
    // A target in the request is not a receipt. Leave a malformed reply
    // unconfirmed even if the original turn subsequently completes.
    const turn_id = extract_turn_id(result);
    if (turn_id !== expected_turn_id
      || [result.turnId, result.turn?.id].some(id => id !== undefined && id !== expected_turn_id)
      || [result.threadId, result.thread?.id].some(id => id !== undefined && id !== thread_id)) {
      throw new Error("turn/steer did not confirm the requested target.");
    }
    const steerState = { accepted: true, targetThreadId: thread_id, targetTurnId: turn_id,
      clientUserMessageId: client_user_message_id, acknowledgedAt: now_iso() };
    const appServerGeneration = result._processGeneration || client.process_generation;
    if (operation_id) await storage.persist_receipt(() => storage.update_dispatch(operation_id, this.ctx.worker_owner, {
      status: "running", phase: "running", chat_id: thread_id, thread_id, turn_id,
      result_json: JSON.stringify({ turnId: turn_id, steerState, appServerResult: result }), last_error: null,
      updated_at: now_iso(), next_attempt_at: null, app_server_generation: appServerGeneration,
    }));
    return {
      ok: true, accepted: true, status: "running", phase: "running", thread_id, threadId: thread_id, turn_id, turnId: turn_id,
      targetThreadId: thread_id, targetTurnId: turn_id, steerState, appServerGeneration, pollRecommended: true,
      nextRecommendedAction: "poll_turn_status", recommendedPollAfterSeconds: 15,
    };
  }

  mark_fork_start_unknown_after_attempt(operation: Payload, args: Payload, reason: string): Payload {
    const now = now_iso();
    const status = "unknown_after_app_server_exit";
    const forkState = fork_state({ ...args, cwd: operation.cwd || args.cwd }, null, optional_string(args._fork_start_attempted_at));
    forkState.startAttempted = forkState.ambiguous = true;
    const result = {
      ok: true, accepted: false, operationType: "fork_thread", status, phase: status,
      sourceThreadId: forkState.sourceThreadId, forkState, appServerGeneration: operation.app_server_generation ?? null,
      lastError: reason, pollRecommended: false, nextRecommendedAction: "inspect_diagnostics", recommendedPollAfterSeconds: 0,
    };
    this.ctx.storage.update_dispatch(operation.operation_id, this.ctx.worker_owner, {
      status, phase: status, result_json: JSON.stringify(result), last_error: reason, completed_at: now, updated_at: now,
      next_attempt_at: null, app_server_generation: result.appServerGeneration,
    });
    return result;
  }

  async fork_thread_resolved(args: Payload): Promise<Payload> {
    const { config, storage, catalog } = this.ctx;
    const operation_id = optional_string(args._operation_id), source_thread_id = required_string(args, "source_thread_id");
    const cwd = canonical_existing_path(args.cwd || args._resolved_project_path);
    if (!cwd || !is_allowed_path(cwd, config.allowed_roots)) throw invalid_argument("Requested cwd is outside the allowlist.", { cwd: cwd || args.cwd });
    let project_id = optional_string(args.project_id);
    const model = optional_string(args.model), ephemeral = !!args.ephemeral, timeout_seconds = timeout(args);
    const policy = runtime_policy(args, config);
    const { effectiveApprovalPolicy: approval_policy, effectiveSandbox: sandbox } = policy;
    validate_fork_config(args.fork_config);
    const client = await this.ctx.app();
    this.signal(args)?.throwIfAborted();
    let thread_id = optional_string(args._resolved_thread_id), attempted_at = optional_string(args._fork_start_attempted_at);
    const recovered = !!thread_id;
    let fork_result: Payload;
    if (thread_id) {
      fork_result = { thread: { id: thread_id }, cwd, recovered: true };
    } else {
      if (config.bound_projects !== null) catalog.require_bound_thread(source_thread_id, project_id, cwd);
      attempted_at ||= now_iso();
      // A fork cannot be made idempotent by the app server. The attempted
      // marker must be durable before the RPC, even if it never responds.
      const request = {
        ...args, _fork_start_attempted: true, _fork_start_attempted_at: attempted_at, _fork_source_thread_id: source_thread_id,
        _runtime_policy: policy,
      };
      if (operation_id) storage.update_dispatch(operation_id, this.ctx.worker_owner, {
        status: "starting_thread", phase: "starting_thread", request_json: canonical_json(request, true),
        result_json: JSON.stringify({ ok: true, operationType: "fork_thread", forkState: fork_state(args, null, attempted_at) }),
        updated_at: now_iso(), app_server_generation: client.process_generation,
      });
      try {
        fork_result = await client.thread_fork({
          thread_id: source_thread_id, cwd, approval_policy, sandbox, model, config: args.fork_config, ephemeral, timeout_seconds,
        });
      } catch (error) {
        if (!operation_id || (error instanceof CodexMcpError && (error.details.rpcRejected || error.code === "CODEX_PERMISSION_DENIED"))) {
          throw error;
        }
        const detail = redact_text(error instanceof Error ? error.message : String(error), { max_chars: 500 });
        return this.mark_fork_start_unknown_after_attempt(
          { operation_id, cwd, app_server_generation: client.process_generation }, request,
          "Worker lost certainty after thread/fork attempt: " + detail,
        );
      }
      thread_id = extract_thread_id(fork_result);
      if (!thread_id) throw send_failed("thread/fork did not return thread id");
    }
    const generation = fork_result._processGeneration || client.process_generation;
    const result_cwd = canonical_existing_path(fork_result.cwd || cwd);
    if (config.bound_projects !== null) catalog.require_bound_project(project_id, result_cwd);
    if (!result_cwd || !is_allowed_path(result_cwd, config.allowed_roots)) {
      throw invalid_argument("Forked thread cwd is outside the allowlist.", { cwd: result_cwd || fork_result.cwd || cwd });
    }
    project_id ||= project_id_for_path(result_cwd);
    const denial = recovered ? null : record_applied_policy(policy, config, fork_result, "thread/fork");
    const forkState = fork_state({ ...args, cwd: result_cwd }, thread_id, attempted_at);
    const forkResult = redact_payload(fork_result);
    const base = {
      ok: true, accepted: true, operationType: "fork_thread", chat_id: thread_id, chatId: thread_id, thread_id, threadId: thread_id,
      project_id, projectId: project_id, sourceThreadId: source_thread_id, forkState, effectiveApprovalPolicy: approval_policy,
      effectiveSandbox: sandbox, effectiveCwd: result_cwd, effectiveModel: model, appServerGeneration: generation, forkResult,
      ...runtime_policy_public_fields(policy),
    };
    const status = forkState.hasInitialMessage ? "starting_turn" : "completed";
    if (operation_id) await storage.persist_receipt(() => storage.update_dispatch(operation_id, this.ctx.worker_owner, {
      status, phase: status, chat_id: thread_id, thread_id, project_id, cwd: result_cwd, result_json: JSON.stringify(base),
      last_error: null, completed_at: forkState.hasInitialMessage ? null : now_iso(), updated_at: now_iso(),
      next_attempt_at: null, app_server_generation: generation,
      ...this.policy_receipt(operation_id, policy, denial),
    }));
    if (denial) throw denial;
    if (!forkState.hasInitialMessage) return {
      ...base, status, phase: status, pollRecommended: false, nextRecommendedAction: "read_forked_thread", recommendedPollAfterSeconds: 0,
    };
    const turn = await this.issue_turn({ chat_id: thread_id, thread_id, project_id, cwd: result_cwd }, String(args.message), {
      ...args, chat_id: thread_id, project_id, _resolved_thread_id: thread_id, _resolved_project_path: result_cwd,
      _skip_prompt_dedup: true, _prompt_submission_id: null,
    }, timeout_seconds);
    forkState.turnId = optional_string(turn.turnId) || optional_string(turn.turn_id);
    const result = {
      ...turn, operationType: "fork_thread", sourceThreadId: source_thread_id, forkState, forkResult,
      appServerGeneration: turn.appServerGeneration || generation,
    };
    if (operation_id) storage.update_operation(operation_id, {
      result_json: JSON.stringify(result), updated_at: now_iso(), app_server_generation: result.appServerGeneration,
    });
    return result;
  }
}
