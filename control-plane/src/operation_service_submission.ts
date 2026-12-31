import { randomUUID } from "node:crypto";
import {
  bounded_int, canonical_json, isObject, new_id, now_iso, optional_string, required_string, type Payload,
} from "./common.js";
import { canonical_existing_path, is_allowed_path, path_key } from "./config.js";
import { busy, CodexMcpError, invalid_argument, project_not_found, send_failed, state_busy, thread_not_found } from "./errors.js";
import { operation_client_request_id, operation_request_payload } from "./operation_payloads.js";
import { dedup_metadata_for_result } from "./operation_service_prompts.js";
import { is_sqlite_busy, sqlite_busy_details } from "./storage_database.js";
import {
  apply_operation_policy, DEFAULT_TOOL_START_TIMEOUT_SECONDS, PI_SELECTION_FIELDS, PI_THINKING_LEVELS, validate_output_schema,
} from "./tool_inputs.js";
import type { ToolService } from "./tools.js";

export interface SchedulingOptions {
  agent_id?: string | null;
  priority?: string;
  estimated_cost_class?: string;
  resource_keys?: string[];
  queued_reason?: string | null;
}

function resource_keys_value(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw invalid_argument("resource_keys must be an array of strings.");
  if (value.length > 50) throw invalid_argument("Too many resource_keys.", { maxItems: 50, actualItems: value.length });
  const keys = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const key = typeof raw === "string" ? raw.trim() : "";
    if (!key) throw invalid_argument("resource_keys entries must be non-empty strings.", { index });
    if (Array.from(key).length > 300) throw invalid_argument("resource_keys entry is too long.", { index, maxLength: 300 });
    keys.add(key.replace(/\s+/gu, " "));
  }
  return [...keys];
}

function thread_mode_value(value: unknown, operation_type: string): string {
  const continuation = ["send_message", "execute_plan", "steer_turn"].includes(operation_type);
  if (value == null || value === "") return operation_type === "start_chat" ? "new_thread" : continuation ? "continue_thread" : "auto";
  const thread_mode = String(value).trim();
  if (!["new_thread", "continue_thread", "auto"].includes(thread_mode)) {
    throw invalid_argument("Unsupported thread_mode.", { thread_mode });
  }
  if (operation_type === "start_chat" && thread_mode === "continue_thread") {
    throw invalid_argument("start_chat cannot use thread_mode=continue_thread.");
  }
  if (continuation && thread_mode === "new_thread") {
    throw invalid_argument(operation_type + " cannot use thread_mode=new_thread.", { operation_type });
  }
  return thread_mode;
}

function validate_pi_submission(ctx: ToolService, args: Payload, operation_type: string): void {
  if (!ctx.pi_runner && args.worker_admission !== "existing_only") {
    throw invalid_argument("The pi_rpc runner is not enabled on this control plane.");
  }
  if (!["start_chat", "send_message"].includes(operation_type)) {
    throw invalid_argument("pi_rpc only supports start_chat and send_message.");
  }
  const seconds = args.timeout_seconds === undefined ? DEFAULT_TOOL_START_TIMEOUT_SECONDS : args.timeout_seconds;
  if (!Number.isInteger(seconds) || seconds < 1) throw invalid_argument("Pi timeout_seconds must be a positive integer.");
  const unsupported = [
    "sandbox", "approval_policy", "model", "reasoning_effort", "collaboration_mode", "fork_config", "output_schema",
    "input_items", "workflow_id", "source_thread_id", "thread_id", "expected_turn_id",
  ].filter(key => args[key] != null && args[key] !== "");
  unsupported.push(...["ephemeral", "force", "allow_historical_continuation"].filter(key => args[key]));
  if (unsupported.length) throw invalid_argument("These options are not supported by the native Pi runner.", { unsupported });
  if ((args.provider == null) !== (args.model_id == null)) throw invalid_argument("Pi provider and model_id must be supplied together.");
  if (args.provider != null) {
    args.provider = required_string(args, "provider");
    args.model_id = required_string(args, "model_id");
  }
  if (args.thinking_level != null && !PI_THINKING_LEVELS.includes(args.thinking_level)) {
    throw invalid_argument("Unsupported Pi thinking_level.", { allowed_levels: PI_THINKING_LEVELS });
  }
}

function validate_target_fields(args: Payload, kind: string, message: string | null): void {
  if (kind === "start_chat" && !optional_string(args.project_id)) throw invalid_argument("codex_submit_task start_chat requires project_id");
  if (kind === "send_message" && !optional_string(args.chat_id)) throw invalid_argument("codex_submit_task send_message requires chat_id");
  if (kind === "execute_plan" && !(optional_string(args.workflow_id) || optional_string(args.chat_id))) {
    throw invalid_argument("codex_submit_task execute_plan requires workflow_id or chat_id");
  }
  if (kind === "steer_turn" && !(optional_string(args.thread_id) && optional_string(args.expected_turn_id))) {
    throw invalid_argument("codex_submit_task steer_turn requires thread_id and expected_turn_id");
  }
  if (kind === "fork_thread") {
    if (!optional_string(args.source_thread_id)) throw invalid_argument("codex_submit_task fork_thread requires source_thread_id");
    if (args.fork_config != null && !isObject(args.fork_config)) throw invalid_argument("fork_config must be an object when provided.");
  }
  for (const name of ["output_schema", "input_items"]) {
    if (args[name] == null || (name === "input_items" && args[name] === "")) continue;
    if (kind === "steer_turn") throw invalid_argument("codex_submit_task steer_turn does not support " + name + ".");
    if (kind === "fork_thread" && !message) throw invalid_argument("codex_submit_task fork_thread " + name + " requires an initial message.");
  }
}

interface Target {
  project_id: string | null;
  cwd: string | null;
  chat_id: string | null;
  thread_id: string | null;
  workflow: Payload | null;
}

function resolve_target(ctx: ToolService, args: Payload, operation_id: string, kind: string): Target {
  const { catalog, config, operations, storage } = ctx;
  let project_id = optional_string(args.project_id);
  let cwd: string | null = null;
  let chat_id = optional_string(args.chat_id);
  let thread_id: string | null = null;
  let workflow: Payload | null = null;
  if (args.runner === "pi_rpc") {
    [chat_id, project_id, cwd] = operations.targets.resolve_pi_submission(kind, operation_id, chat_id, project_id, args.cwd);
    thread_id = chat_id;
    Object.assign(args, { chat_id, project_id, cwd });
  } else if (kind === "steer_turn") {
    thread_id = required_string(args, "thread_id");
    const expected_turn_id = required_string(args, "expected_turn_id");
    const target = operations.targets.validate_steer_target(thread_id, expected_turn_id);
    if (config.bound_projects !== null && project_id && project_id !== target.project_id) {
      throw invalid_argument("The steer target belongs to a different project.");
    }
    chat_id = optional_string(target.chat_id) || thread_id;
    project_id = optional_string(target.project_id) || project_id;
    cwd = optional_string(target.project_path);
    Object.assign(args, { chat_id, thread_id, expected_turn_id, _resolved_thread_id: thread_id });
  } else if (kind === "fork_thread") {
    const source_thread_id = required_string(args, "source_thread_id");
    const source = operations.targets.resolve_fork_source_context(source_thread_id, args.cwd, project_id);
    project_id = optional_string(source.projectId);
    cwd = optional_string(source.projectPath);
    chat_id = null;
    Object.assign(args, { source_thread_id, project_id, cwd, _resolved_project_path: cwd });
  } else if (kind === "start_chat") {
    const project = catalog.get_project(String(project_id));
    if (!project) throw project_not_found(String(project_id));
    args.project_id = project_id = project.project_id;
    cwd = canonical_existing_path(args.cwd || project.path);
    if (!is_allowed_path(cwd, config.allowed_roots)) throw invalid_argument("Requested cwd is outside the allowlist.", { cwd });
  } else if (kind === "send_message" && config.bound_projects === null) {
    const resolution = ctx.thread_resolver.resolve(String(chat_id), project_id, { refresh_catalog: true });
    if (!resolution) throw thread_not_found(String(chat_id));
    const { chat } = resolution;
    project_id = chat.project_id;
    chat_id = chat.chat_id;
    thread_id = chat.thread_id;
    cwd = canonical_existing_path(chat.project_path || (project_id && catalog.get_project(project_id)?.path));
    if (!cwd || !is_allowed_path(cwd, config.allowed_roots)) {
      throw invalid_argument("Chat project path is outside the allowlist.", { project_path: chat.project_path });
    }
  } else {
    const workflow_id = kind === "execute_plan" && optional_string(args.workflow_id);
    if (workflow_id) {
      workflow = storage.get_workflow(workflow_id);
      if (!workflow) throw invalid_argument("Codex workflow was not found.", { workflow_id });
      if (config.bound_projects !== null && chat_id !== null && chat_id !== workflow.thread_id) {
        throw invalid_argument("The requested chat does not match the workflow thread.");
      }
      project_id = String(workflow.project_id || "");
      thread_id = chat_id = String(workflow.thread_id || "");
    }
    if (config.bound_projects !== null) {
      const project = catalog.require_bound_thread(chat_id || "", project_id, args.cwd);
      project_id = project.project_id;
      cwd = project.path;
      thread_id = chat_id;
      Object.assign(args, { project_id, cwd, chat_id });
    } else if (chat_id) {
      const chat = catalog.get_chat(chat_id, project_id);
      if (chat) {
        project_id = chat.project_id;
        chat_id = chat.chat_id;
        thread_id = chat.thread_id;
        if (chat.project_path) cwd = canonical_existing_path(chat.project_path);
      }
    }
    if (cwd == null) {
      const project = project_id && catalog.get_project(project_id);
      if (!project) throw project_not_found(String(project_id));
      args.project_id = project_id = project.project_id;
      cwd = canonical_existing_path(project.path);
    }
    if (!cwd || !is_allowed_path(cwd, config.allowed_roots)) throw invalid_argument("Requested cwd is outside the allowlist.", { cwd });
    if (workflow && thread_id) Object.assign(args, { chat_id, project_id, _resolved_thread_id: thread_id, _resolved_project_path: cwd });
  }
  return { project_id, cwd, chat_id, thread_id, workflow };
}

export function submit_task(ctx: ToolService, input: Payload): Payload {
  const { storage, operations, catalog, config } = ctx;
  const { targets, prompts } = operations;
  const args = { ...input };
  const kind = required_string(args, "operation_type");
  if (!["start_chat", "send_message", "execute_plan", "steer_turn", "fork_thread"].includes(kind)) {
    throw invalid_argument("Unsupported operation_type", { operation_type: kind });
  }
  const runner = args.runner === undefined ? "codex_app_server" : args.runner;
  if (runner !== "codex_app_server" && runner !== "pi_rpc") throw invalid_argument("Unsupported task runner.", { runner });
  const is_pi = runner === "pi_rpc";
  if (is_pi) validate_pi_submission(ctx, args, kind);
  else if (PI_SELECTION_FIELDS.some(key => args[key] != null)) {
    throw invalid_argument("provider, model_id and thinking_level are only supported by pi_rpc.");
  }
  if (config.bound_projects !== null) {
    if ("_resolved_thread_id" in args || "_resolved_project_path" in args) {
      throw invalid_argument("Internal task targets cannot be supplied by the caller.");
    }
    if (args.project_id != null || args.cwd != null) {
      // Normalize both aliases before looking up an existing request.
      const project = catalog.require_bound_project(args.project_id, args.cwd);
      Object.assign(args, { project_id: project.project_id, cwd: project.path });
    }
  }
  const model = optional_string(args.model), reasoning_effort = optional_string(args.reasoning_effort);
  if (kind === "steer_turn" && (model || reasoning_effort)) {
    throw invalid_argument("codex_submit_task steer_turn cannot change model or reasoning effort.");
  }
  const message = kind === "fork_thread" ? optional_string(args.message) : required_string(args, "message");
  if (kind === "fork_thread" && reasoning_effort && !message) {
    throw invalid_argument("codex_submit_task fork_thread reasoning_effort requires an initial message.");
  }
  const explicit_id = optional_string(args.client_request_id);
  const admission = args.worker_admission;
  if (admission !== undefined && admission !== "require_compatible" && admission !== "existing_only") {
    throw invalid_argument("Unsupported worker_admission.");
  }
  if (admission === "existing_only" && !explicit_id) throw invalid_argument("existing_only requires client_request_id.");
  const priority = String(args.priority || "normal").trim().toLowerCase();
  if (!["low", "normal", "high"].includes(priority)) throw invalid_argument("Unsupported operation priority.", { priority });
  const estimated_cost_class = String(args.estimated_cost_class || "normal").trim().toLowerCase();
  if (!["light", "normal", "heavy"].includes(estimated_cost_class)) {
    throw invalid_argument("Unsupported estimated_cost_class.", { estimated_cost_class });
  }
  const resource_keys = resource_keys_value(args.resource_keys);
  const schedule = { agent_id: optional_string(args.agent_id), priority, estimated_cost_class, resource_keys };
  const thread_mode = thread_mode_value(args.thread_mode, kind);
  const dedup_policy = args.dedup_policy == null || args.dedup_policy === "" ? "active_prompt_guard" : String(args.dedup_policy).trim();
  if (!["idempotency_only", "active_prompt_guard", "allow_parallel_with_resource_keys"].includes(dedup_policy)) {
    throw invalid_argument("Unsupported dedup_policy.", { dedup_policy });
  }
  const allow_historical_continuation = !!args.allow_historical_continuation && (kind !== "start_chat" || thread_mode === "auto");
  const existing = explicit_id && storage.get_operation_by_client_request_id(explicit_id);
  if (existing) {
    targets.require_same_submission(existing, runner, kind, args);
    if (admission !== "existing_only") {
      operations.ensure_operation_scheduling(existing, { ...schedule, queued_reason: "idempotent_existing_operation" });
      if (ctx.can_schedule_inline()) operations.schedule_operation_if_needed(existing);
    }
    const status = operations.operation_status_payload(existing, {
      last_messages: 10, message_max_chars: bounded_int(args.first_message_max_chars ?? 8000, 500, 200000),
    });
    return { ...status, idempotent: true, idempotencyScope: "operation" };
  }
  if (admission === "existing_only") {
    // A lost response or a different state DB is not proof of non-execution.
    throw new CodexMcpError("CODEX_SUBMISSION_UNCONFIRMED", "The submitted operation is not visible in this state DB.", {}, true);
  }

  validate_target_fields(args, kind, message);
  const [schema, schema_state] = validate_output_schema(args.output_schema);
  const operation_id = randomUUID(), now = now_iso();
  const actual: Payload = { ...args, model, reasoning_effort };
  apply_operation_policy(actual, config);
  const { project_id, cwd, workflow, ...initial } = resolve_target(ctx, actual, operation_id, kind);
  const [items, item_state] = prompts.normalize_turn_input_items(message || "", args.input_items, cwd || "");
  let basis = String(args._prompt_dedup_basis || prompts.prompt_dedup_basis(kind, message || "", workflow));
  if (schema_state) basis += "\noutput_schema:" + schema_state.schemaHash;
  if (item_state) basis += "\ninput_items:" + item_state.dedupHash;
  const workflow_id = optional_string(args.workflow_id);

  // A competing submitter cannot interleave the prompt guard and the durable
  // insert, nor can a failed insert leave a permanent active prompt behind.
  const persist = () => storage.transaction(() => {
    let { chat_id, thread_id } = initial;
    const concurrent = explicit_id && storage.get_operation_by_client_request_id(explicit_id);
    if (concurrent) {
      targets.require_same_submission(concurrent, runner, kind, args, is_pi ? cwd : null);
      operations.ensure_operation_scheduling(concurrent, { ...schedule, queued_reason: "idempotent_existing_operation" });
      return { operation: concurrent, created: false, metadata: null };
    }
    // Recheck under the write lock, after both idempotency lookups but
    // before allocating a prompt, schedule or operation. Slots may be full.
    if (admission === "require_compatible") {
      const { ready, reason } = ctx.worker.worker_admission(runner);
      if (!ready) throw new CodexMcpError("CODEX_WORKER_UNAVAILABLE", "No compatible worker is available.", { reason }, true);
    }
    let dedup: Payload | null = null;
    if (kind !== "steer_turn" && kind !== "fork_thread") {
      dedup = prompts.prepare_prompt_submission({
        project_id, project_path_key: (is_pi ? "pi_rpc:" : "") + path_key(cwd),
        operation_type: kind, message: message || "", dedup_basis: basis, operation_id, chat_id, thread_id, workflow_id,
        strict_hash_only: !!item_state, resource_keys, dedup_policy, allow_historical_continuation,
      });
    }
    const metadata = dedup?.action === "continue_existing_chat" ? dedup : null;
    const operation_type = metadata ? "send_message" : kind;
    const request = operation_request_payload(actual, { operation_type, message });
    if (config.inherit_permissions) {
      for (const key of ["sandbox", "approval_policy", "fork_config"]) delete request[key];
    }
    if (actual._resolved_thread_id) request._resolved_thread_id = actual._resolved_thread_id;
    if (actual._resolved_project_path) request._resolved_project_path = actual._resolved_project_path;
    if (metadata) {
      chat_id = optional_string(metadata.existingChatId) || optional_string(metadata.existingThreadId);
      thread_id = optional_string(metadata.existingThreadId) || chat_id;
      if (!chat_id || !thread_id) throw send_failed("Prompt duplicate has no resumable thread.", {
        duplicateOfSubmissionId: metadata.duplicateOfSubmissionId,
      });
      const active = targets.active_turn_for_thread(thread_id);
      if (active) throw busy(thread_id, String(active.status || "running"));
      Object.assign(request, { chat_id, project_id, _resolved_thread_id: thread_id, _resolved_project_path: cwd,
        _dedup_metadata: metadata, original_operation_type: kind });
    }
    // A follow-up may target an otherwise settled origin while its previous
    // continuation still owns the session. Inline clients have no scheduler.
    if (thread_id && operation_type === "send_message" && storage.get(`
      SELECT 1 FROM codex_operations WHERE thread_id = ? AND (
        phase = 'recovery_pending' OR (? AND request_json ->> 'runner' = 'pi_rpc'
          AND status IN ('queued', 'starting_turn', 'running'))
      ) LIMIT 1`, [thread_id, Number(is_pi && ctx.can_schedule_inline())])) throw busy(thread_id, "recovery_pending");
    Object.assign(request, {
      _skip_prompt_dedup: true, _prompt_submission_id: dedup?.promptSubmissionId ?? null,
      thread_mode, dedup_policy, allow_historical_continuation, _operation_id: operation_id,
    });
    if (kind === "execute_plan") Object.assign(request, { _prompt_dedup_operation_type: kind, _prompt_dedup_basis: basis });
    if (schema && schema_state) Object.assign(request, {
      _output_schema: schema, _output_schema_state: schema_state, output_schema_hash: schema_state.schemaHash,
    });
    if (item_state) Object.assign(request, { _input_items: items, _input_item_state: item_state });
    if (isObject(actual._runtime_policy)) request._runtime_policy = actual._runtime_policy;
    const client_request_id = explicit_id || operation_client_request_id(request) + ":" + new_id().slice(0, 8);
    const created = storage.create_operation({
      operation_id, client_request_id, operation_type, status: "queued", phase: "queued", project_id, chat_id, thread_id,
      turn_id: kind === "steer_turn" ? optional_string(actual.expected_turn_id) : null,
      workflow_id, cwd, title: optional_string(args.title), request_json: canonical_json(request, true),
      result_json: null, last_error: null, attempt_count: 0, max_attempts: is_pi ? 1 : 3,
      created_at: now, updated_at: now, started_at: null, completed_at: null, app_server_generation: null,
      submitter_config_fingerprint: ctx.config_fingerprint,
    });
    const operation = created ? storage.get_operation(operation_id) : storage.get_operation_by_client_request_id(client_request_id);
    if (!operation) throw send_failed("Failed to create Codex operation.");
    if (!created) {
      if (dedup?.promptSubmissionId) storage.update_prompt_submission(dedup.promptSubmissionId, { status: "failed", updated_at: now_iso() });
      targets.require_same_submission(operation, runner, kind, args, is_pi ? cwd : null);
    }
    operations.ensure_operation_scheduling(operation, {
      ...schedule, queued_reason: ctx.can_schedule_inline() ? null : "waiting_for_worker",
    });
    return { operation, created, metadata };
  });

  let result;
  try {
    // Only BEGIN IMMEDIATE is retried, by storage. Never replay a partially
    // executed prompt/operation transaction or start a second wait budget.
    result = persist();
  } catch (error) {
    if (error instanceof CodexMcpError || !is_sqlite_busy(error)) throw error;
    // Only this attempt is known to have failed before COMMIT. A concurrent
    // insert or a failed lookup cannot be used as proof of non-submission.
    const absent = explicit_id && !storage.connection.isTransaction && !storage.get_operation_by_client_request_id(explicit_id);
    throw state_busy("MCP state DB is busy while creating the durable operation.", {
      ...sqlite_busy_details(error), client_request_id: explicit_id, operationType: kind,
      ...(absent ? { submissionState: "not_committed" } : {}),
    });
  }
  if (ctx.can_schedule_inline()) operations.schedule_operation_if_needed(result.operation);
  const status = operations.operation_status_payload(result.operation, { last_messages: 10, message_max_chars: 8000 });
  return { ...status, idempotent: !result.created, ...dedup_metadata_for_result(result.metadata) };
}
