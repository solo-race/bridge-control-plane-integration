import { dirname, join } from "node:path";
import type { ToolName } from "./agent_contract.js";
import {
  attempt_scope_from_args, build_guidance_for_error, build_guidance_for_payload,
  cooldown_after_attempt, guard_key_for, guidance_text, loop_guard_state, SCHEMA_VERSION,
} from "./agent_guidance.js";
import { AgentSafeRedactor } from "./agent_safe_redactor.js";
import { ProjectChatCatalog } from "./catalog.js";
import { ChatService } from "./chat_service.js";
import { CodexAppServerClient, recover_app_server_exits } from "./codex_app_server.js";
import { isObject, new_id, now_iso, optional_string, type Payload } from "./common.js";
import { ServerConfig } from "./config.js";
import { config_fingerprint } from "./diagnostic_payloads.js";
import { DiagnosticService } from "./diagnostic_service.js";
import { redact_payload } from "./diagnostics.js";
import { CodexMcpError, invalid_argument, send_failed, state_busy } from "./errors.js";
import { get_logger } from "./logging_utils.js";
import { OperationService } from "./operation_service.js";
import { PendingInteractionManager } from "./pending_interactions.js";
import { PiRpcRunner } from "./pi_rpc.js";
import { ReviewService } from "./review_service.js";
import { RuntimeService } from "./runtime_service.js";
import { normalize_public_status_payload } from "./status_assembler.js";
import { McpStorage } from "./storage.js";
import { is_sqlite_busy, sqlite_busy_details } from "./storage_database.js";
import { ThreadLifecycleService } from "./thread_lifecycle_service.js";
import { ThreadResolver } from "./thread_resolver.js";
import {
  CLIENT_MODE_COMPATIBILITY_WRITE_TOOLS, WORKER_COMMAND_TOOLS, codex_get_agent_contract,
} from "./tool_schemas.js";
import { WorkerService } from "./worker_service.js";
import { WorkflowService } from "./workflow_service.js";

const log = get_logger("tools");
type Handler = (args: Payload) => Payload | Promise<Payload>;

interface GuidanceAttempt {
  action: string;
  args: Payload;
  result: Payload;
  status: string;
  count_attempt: boolean;
  force?: boolean;
}

export class ToolService {
  readonly storage: McpStorage;
  readonly worker_owner = new_id("mcp:" + process.pid + ":");
  readonly config_fingerprint: string;
  readonly allow_cross_config_recovery: boolean;
  readonly startup_recovery: Payload;
  readonly catalog: ProjectChatCatalog;
  readonly thread_resolver: ThreadResolver;
  readonly agent_safe_redactor = new AgentSafeRedactor();
  app_server: CodexAppServerClient | null = null;
  readonly interactions?: PendingInteractionManager;
  readonly pi_runner: PiRpcRunner | null;
  readonly operation_tasks = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  runtime_capabilities_cache: Payload | null = null;
  runtime_capabilities_cache_key: string | null = null;
  runtime_capabilities_cache_at: number | null = null;
  readonly chats = new ChatService(this);
  readonly operations = new OperationService(this);
  readonly workflows = new WorkflowService(this);
  readonly reviews = new ReviewService(this);
  readonly runtime = new RuntimeService(this);
  readonly lifecycle = new ThreadLifecycleService(this);
  readonly worker = new WorkerService(this);
  readonly diagnostics = new DiagnosticService(this);

  constructor(readonly config = ServerConfig.load(join(import.meta.dirname, ".."))) {
    this.config_fingerprint = config_fingerprint(config);
    // Standalone emergency recovery must never override a Bridge runner grant.
    this.allow_cross_config_recovery = config.bridge_project_ids === null
      && process.env.CODEX_MCP_ALLOW_CROSS_CONFIG_RECOVERY === "1";
    this.storage = new McpStorage(config.state_db_path);
    this.storage.connect();
    try {
      if (this.can_execute_operations()) {
        this.interactions = new PendingInteractionManager(this.storage);
        recover_app_server_exits(this.storage);
        this.operations.restore_pi_outcomes();
        this.startup_recovery = this.storage.recover_startup_operations({ now: now_iso() });
      } else {
        this.startup_recovery = { skipped: true, executionMode: config.execution_mode, reason: "This MCP process is not allowed to execute durable operations." };
      }
    } catch (error) {
      // A failed startup cannot dispatch until recovery has run successfully.
      this.storage.close();
      throw error;
    }
    this.catalog = new ProjectChatCatalog(config, this.storage);
    this.thread_resolver = new ThreadResolver({ catalog: this.catalog, storage: this.storage });
    this.pi_runner = config.pi_binary_path
      ? new PiRpcRunner(config.pi_binary_path, dirname(config.state_db_path), { capacity: config.max_active_turns_global })
      : null;
  }

  can_schedule_inline(): boolean { return this.config.execution_mode === "inline"; }
  can_execute_operations(): boolean { return this.can_schedule_inline() || this.config.execution_mode === "worker"; }
  delegates_control_to_worker(): boolean { return this.config.execution_mode === "client"; }

  async app(): Promise<CodexAppServerClient> {
    this.app_server ??= new CodexAppServerClient(this.config, this.storage, this.catalog,
      (id, response) => this.reviews.record_review_receipt(id, response), this.interactions);
    await this.app_server.start();
    return this.app_server;
  }

  async close(): Promise<void> {
    const tasks = [...this.operation_tasks.values()];
    for (const task of tasks) task.controller.abort();
    // Stop the subprocesses before joining: outstanding requests on their
    // pipes must unblock even when their regular deadline is minutes away.
    await Promise.allSettled([this.app_server?.stop(), this.pi_runner?.close(), ...tasks.map(t => t.promise)]);
    this.operation_tasks.clear();
    this.app_server?.flush_exit_before_close();
    try { this.operations.flush_pi_outcomes(); }
    catch (error) {
      if (!is_sqlite_busy(error)) throw error;
      log.warning("Pi outcome still blocked at shutdown; keeping the operation unconfirmed.");
    } finally { this.storage.close(); }
  }

  private delegated_compatibility_write_payload(name: string, args: Payload): Payload {
    const approve = name === "codex_execute_plan" && optional_string(args.workflow_id) && !args.force;
    const payload = { ...args };
    if (name === "codex_start_chat") payload.operation_type = "start_chat";
    else if (name === "codex_send_message") payload.operation_type = "send_message";
    else if (name === "codex_execute_plan") {
      if (!approve) {
        payload.operation_type = "execute_plan";
        payload.message ??= "Implement the plan.";
      }
    } else throw invalid_argument("Unsupported compatibility write tool: " + name);
    const result = approve ? this.workflows.codex_approve_plan(payload) : this.operations.codex_submit_task(payload);
    result.compatibilityDelegated = true;
    result.operationSource = "compatibility_delegated_to_durable_queue";
    result.compatibilityWarning ??= approve
      ? "This compatibility workflow write was delegated to the durable approval path because this MCP process runs in client mode."
      : "This compatibility write tool was delegated to the durable worker queue because this MCP process runs in client mode.";
    return result;
  }

  enqueue_worker_command(tool_name: string, args: Payload): Payload {
    const request = this.lifecycle.worker_request(tool_name, args);
    const commandId = new_id("cmd_");
    const now = now_iso();
    this.storage.create_worker_command({
      command_id: commandId, command_type: tool_name, status: "queued",
      request, created_at: now, updated_at: now,
    });
    const payload: Payload = {
      ok: true, commandId, commandType: tool_name, status: "queued", executionMode: this.config.execution_mode,
      nextRecommendedAction: "poll_worker_command", recommendedPollAfterSeconds: 2, pollRecommended: true,
      agentGuidance: {
        schemaVersion: SCHEMA_VERSION, problemState: "wait",
        summary: "Control action was delegated to the central MCP worker.",
        instructions: [{
          kind: "poll", toolName: "codex_get_worker_command_status", arguments: { command_id: commandId },
          dryRunFirst: false, stopIf: "status is completed or failed", continueIf: "status is queued or running",
        }],
        loopGuard: {
          guardKey: "worker-command:" + commandId, attemptCount: 0, maxAttempts: 1,
          allowed: true, blockedReason: null, escalationAction: null,
        },
        evidenceRefs: [{ type: "workerCommand", id: commandId }],
      },
      agentGuidanceText: "Команда передана центральному MCP worker. Не выполняй это действие повторно напрямую. "
        + "Опроси codex_get_worker_command_status по commandId и продолжай только после completed.",
    };
    if (tool_name === "codex_get_runtime_capabilities") {
      payload.refreshCommandId = commandId;
      payload.runtimeCapabilities = {
        status: "refresh_queued", cacheSource: "worker_command",
        workerRuntimeSnapshot: this.runtime.worker_runtime_snapshot_for_client(),
      };
      payload.cacheState = { hit: false, source: "worker_command", refreshQueued: true };
    }
    return payload;
  }

  private with_guidance(payload: Payload, guidance: Payload | null): Payload {
    if (guidance) {
      payload.agentGuidance = guidance;
      payload.agentGuidanceText = guidance_text(guidance);
      payload.recoveryAttemptState = guidance.loopGuard;
    }
    return payload;
  }

  attach_agent_guidance(payload: Payload, { surface }: { surface: string }): Payload {
    return this.with_guidance(payload, build_guidance_for_payload(payload, {
      surface, attempt_lookup: key => this.storage.get_agent_guidance_attempt(key),
    }));
  }

  attach_error_guidance(payload: Payload, { tool_name }: { tool_name: string }): Payload {
    if (!isObject(payload.error)) return payload;
    // The retry-same-id guidance is not valid for a control command or a
    // non-SQLite state conflict. Don't query a locked DB to build the error.
    if (payload.error.code === "CODEX_STATE_BUSY") {
      const details = payload.error.details;
      if (details?.category !== "sqlite_busy" || !details.client_request_id) return payload;
      return this.with_guidance(payload, build_guidance_for_error(payload.error, { tool_name }));
    }
    return this.with_guidance(payload, build_guidance_for_error(payload.error, {
      tool_name, attempt_lookup: key => this.storage.get_agent_guidance_attempt(key),
    }));
  }

  record_guidance_attempt({ action, args, result, status, count_attempt, force = false }: GuidanceAttempt): Payload {
    const [scope_type, scope_id] = attempt_scope_from_args(action, args);
    const scope = { scope_type, scope_id, action };
    const guard_key = guard_key_for({ ...scope, category: "action:" + action, target: {} });
    const now = now_iso();
    const current = this.storage.get_agent_guidance_attempt(guard_key);
    const cooldown_until = count_attempt
      ? cooldown_after_attempt(action, (current?.attempt_count ?? 0) + 1, { now, failed_forced: force && status === "failed" })
      : current?.cooldown_until ?? null;
    const row = this.storage.record_agent_guidance_attempt({
      ...scope, guard_key, status, created_at: now, cooldown_until, result: redact_payload(result), count_attempt,
    });
    return loop_guard_state({ ...scope, guard_key, attempt_row: row, now });
  }

  finalize_public_result(tool_name: string, payload: Payload): Payload {
    const mode = tool_name === "codex_get_diagnostic_logs" && payload.includePayload ? "raw_audit" : "agent_safe";
    return this.agent_safe_redactor.redact(normalize_public_status_payload(payload, { surface: tool_name }), { mode });
  }

  // Only this explicit, exhaustively typed allowlist is reachable from stdio.
  private readonly handlers: Record<ToolName, Handler> = {
    codex_get_agent_contract,
    codex_list_projects: args => this.chats.codex_list_projects(args),
    codex_list_project_chats: args => this.chats.codex_list_project_chats(args),
    codex_list_active_chats: args => this.chats.codex_list_active_chats(args),
    codex_search_chats: args => this.chats.codex_search_chats(args),
    codex_get_chat_status: args => this.chats.codex_get_chat_status(args),
    codex_get_chat: args => this.chats.codex_get_chat(args),
    codex_send_message: args => this.operations.writes.codex_send_message(args),
    codex_start_chat: args => this.operations.writes.codex_start_chat(args),
    codex_get_turn_status: args => this.operations.codex_get_turn_status(args),
    codex_execute_plan: args => this.operations.writes.codex_execute_plan(args),
    codex_submit_task: args => this.operations.codex_submit_task(args),
    codex_get_operation_status: args => this.operations.codex_get_operation_status(args),
    codex_start_plan_workflow: args => this.workflows.codex_start_plan_workflow(args),
    codex_get_workflow_status: args => this.workflows.codex_get_workflow_status_async(args),
    codex_adopt_workflow_plan: args => this.workflows.codex_adopt_workflow_plan(args),
    codex_approve_plan: args => this.workflows.codex_approve_plan(args),
    codex_start_review_workflow: args => this.reviews.codex_start_review_workflow(args),
    codex_list_pending_interactions: args => this.lifecycle.codex_list_pending_interactions(args),
    codex_answer_pending_interaction: args => this.lifecycle.codex_answer_pending_interaction(args),
    codex_interrupt_turn: args => this.lifecycle.codex_interrupt_turn(args),
    codex_archive_thread: args => this.lifecycle.codex_archive_thread(args),
    codex_unarchive_thread: args => this.lifecycle.codex_unarchive_thread(args),
    codex_start_thread_compaction: args => this.lifecycle.codex_start_thread_compaction(args),
    codex_get_thread_compaction_status: args => this.lifecycle.codex_get_thread_compaction_status(args),
    codex_get_worker_status: args => this.worker.codex_get_worker_status(args),
    codex_get_queue_status: args => this.worker.codex_get_queue_status(args),
    codex_get_concurrency_status: args => this.worker.codex_get_concurrency_status(args),
    codex_get_worker_command_status: args => this.worker.codex_get_worker_command_status(args),
    codex_restart_app_server: args => this.runtime.codex_restart_app_server(args),
    codex_get_app_server_status: args => this.runtime.codex_get_app_server_status(args),
    codex_get_runtime_capabilities: args => this.runtime.codex_get_runtime_capabilities(args),
    codex_preflight_project_run: args => this.runtime.codex_preflight_project_run(args),
    codex_health_summary: args => this.diagnostics.codex_health_summary(args),
    codex_collect_diagnostics: args => this.diagnostics.codex_collect_diagnostics(args),
    codex_get_diagnostic_logs: args => this.diagnostics.codex_get_diagnostic_logs(args),
    codex_analyze_issue: args => this.diagnostics.codex_analyze_issue(args),
    codex_repair_issue: args => this.diagnostics.codex_repair_issue(args),
  };

  private dispatch(name: string, args: Payload): Payload | Promise<Payload> {
    if (!Object.hasOwn(this.handlers, name)) throw invalid_argument("Unknown tool: " + name);
    // Runtime-only fields are passed directly between services. An MCP caller
    // cannot use them to skip deduplication or bypass client mode.
    if (Object.keys(args).some(key => key.startsWith("_"))) throw invalid_argument("Private tool argument");
    if (this.can_schedule_inline() && name !== "codex_get_agent_contract" && name !== "codex_get_operation_status"
        && !(name === "codex_submit_task" && args.worker_admission === "existing_only")) {
      this.operations.schedule_recoverable_operations();
    }
    if (this.delegates_control_to_worker()) {
      if (CLIENT_MODE_COMPATIBILITY_WRITE_TOOLS.has(name)) return this.delegated_compatibility_write_payload(name, args);
      if (WORKER_COMMAND_TOOLS.has(name) && (name !== "codex_get_runtime_capabilities" || args.refresh)) {
        return this.enqueue_worker_command(name, args);
      }
    }
    return this.handlers[name as ToolName](args);
  }

  async call(name: string, args: Payload | null = null): Promise<Payload> {
    const start = performance.now();
    try {
      const result = await this.dispatch(name, args ?? {});
      log.info("call done name=%s elapsed_ms=%d", name, Math.trunc(performance.now() - start));
      // These poll builders also serve internal readers and already normalize
      // their payload. Review workflows and live goal refreshes can still
      // contain unprocessed events. Never skip public redaction.
      if (name === "codex_get_operation_status" || name === "codex_get_turn_status" ||
          (name === "codex_get_workflow_status" && result.workflowKind !== "code_review" && !args?.refresh_live_goal)) {
        return this.agent_safe_redactor.redact(result);
      }
      return this.finalize_public_result(name, result);
    } catch (error) {
      const failure = error instanceof CodexMcpError ? error
        : is_sqlite_busy(error) ? state_busy("MCP state DB is busy.", sqlite_busy_details(error))
          : send_failed(error instanceof Error ? error.message : String(error));
      // Storage already logs contended waits, with rate limiting.
      if (failure.details.category !== "sqlite_busy") {
        log.warning("call failed name=%s code=%s retryable=%s", name, failure.code, failure.retryable);
      }
      return this.finalize_public_result(name, this.attach_error_guidance(failure.to_dict(), { tool_name: name }));
    }
  }
}
