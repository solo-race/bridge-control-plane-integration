import { optional_string, required_string, type Payload } from "./common.js";
import { canonical_existing_path, is_allowed_path, is_directory, path_key, project_id_for_path } from "./config.js";
import { busy, invalid_argument, project_not_found, thread_not_found, turn_not_found } from "./errors.js";
import { operation_request_from_row } from "./operation_payloads.js";
import { OPERATION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES } from "./statuses.js";
import { PI_SELECTION_FIELDS } from "./tool_inputs.js";
import type { ToolService } from "./tools.js";

/** Resolve a target from trusted local records, never from the queued request alone. */
export class OperationTargets {
  constructor(readonly ctx: ToolService) {}

  active_turn_for_thread(thread_id: string): Payload | null {
    return this.ctx.storage.get_running_tracked_turns().find(turn => turn.thread_id === thread_id) ?? null;
  }

  validate_steer_target(thread_id: string, expected_turn_id: string): Payload {
    const { storage, config, catalog } = this.ctx;
    const turn = storage.get_tracked_turn(expected_turn_id);
    if (!turn) throw turn_not_found(expected_turn_id);
    const actual_thread_id = optional_string(turn.thread_id);
    if (actual_thread_id !== thread_id) throw invalid_argument("Steer target turn does not belong to the requested thread.", {
      thread_id, expected_turn_id, actual_thread_id,
    });
    if (config.bound_projects !== null) {
      catalog.require_recorded_project(turn.project_id, turn.project_path);
      catalog.require_bound_thread(thread_id, turn.project_id, turn.project_path);
    }
    const status = String(turn.status || "");
    if (!TURN_ACTIVE_STATUSES.has(status)) throw invalid_argument("Steer target turn is not active.", {
      thread_id, expected_turn_id, status,
    });
    return turn;
  }

  resolve_fork_source_context(source_thread_id: string, cwd: unknown, project_id: string | null): Payload {
    const { catalog, config, storage } = this.ctx;
    const explicit = optional_string(cwd);
    if (config.bound_projects !== null) {
      const project = catalog.require_bound_thread(source_thread_id, project_id, explicit);
      return {
        sourceKnown: true, sourceThreadId: source_thread_id, chatId: source_thread_id,
        projectId: project.project_id, projectPath: project.path,
      };
    }
    if (project_id) project_id = catalog.get_project(project_id)?.project_id ?? project_id;
    const chat = catalog.get_chat(source_thread_id, project_id);
    let known = !!chat;
    let chat_id = chat?.chat_id || source_thread_id;
    project_id = chat?.project_id || project_id;
    let path = optional_string(chat?.project_path);
    if (!path) {
      const turn = storage.get_latest_tracked_turn_for_thread(source_thread_id);
      if (turn) {
        known = true;
        chat_id = optional_string(turn.chat_id) || source_thread_id;
        project_id = optional_string(turn.project_id) || project_id;
        path = optional_string(turn.project_path);
      }
    }
    if (!path) {
      const operation = storage.get_latest_operation_for_thread(source_thread_id);
      if (operation) {
        known = true;
        chat_id = optional_string(operation.chat_id) || optional_string(operation.thread_id) || source_thread_id;
        project_id = optional_string(operation.project_id) || project_id;
        path = optional_string(operation.cwd);
      }
    }
    if (!path) {
      const hook = storage.get_hook_thread(source_thread_id);
      if (hook) {
        known = true;
        chat_id = source_thread_id;
        path = optional_string(hook.project_path);
        if (!project_id && path) project_id = project_id_for_path(path);
      }
    }
    if (!known && !explicit) throw thread_not_found(source_thread_id);
    const effective = canonical_existing_path(explicit || path);
    if (!effective || !is_allowed_path(effective, config.allowed_roots)) {
      throw invalid_argument("Requested cwd is outside the allowlist.", { cwd: effective || explicit || path });
    }
    return { sourceKnown: known, sourceThreadId: source_thread_id, chatId: chat_id,
      projectId: project_id || project_id_for_path(effective), projectPath: effective };
  }

  resolve_known_thread_context(thread_id: string, project_id?: string | null): Payload | null {
    const { catalog, storage, config } = this.ctx;
    const turn = storage.get_latest_tracked_turn_for_thread(thread_id);
    const operation = storage.get_latest_operation_for_thread(thread_id);
    const hook = storage.get_hook_thread(thread_id);
    const requested = project_id && (catalog.get_project(project_id)?.project_id || project_id);
    let owner = optional_string(turn?.project_id) || requested;
    let path = optional_string(turn?.project_path);
    let chat_id = optional_string(turn?.chat_id) || thread_id;
    let status = optional_string(turn?.status);
    let source = "tracked_turn";
    if (!path && operation) {
      source = "operation";
      owner = optional_string(operation.project_id) || owner;
      path = optional_string(operation.cwd);
      chat_id = optional_string(operation.chat_id) || optional_string(operation.thread_id) || thread_id;
      status = optional_string(operation.status);
    }
    if (!path && hook) {
      source = "hook_history";
      path = optional_string(hook.project_path);
      if (path && !owner) owner = project_id_for_path(path);
      status = "completed";
    }
    if (requested && owner && requested !== owner) return null;
    const effective = canonical_existing_path(path);
    if (!effective || !is_allowed_path(effective, config.allowed_roots)) return null;
    return {
      threadId: thread_id, chatId: chat_id, projectId: owner || project_id_for_path(effective),
      projectPath: effective, status, source, trackedTurn: turn, operation, hookThread: hook,
    };
  }

  registered_pi_project_path(project_id: string, bound_cwd?: string | null): string {
    const project = this.ctx.catalog.get_registered_project(project_id);
    if (!project) throw project_not_found(project_id);
    const path = project.path;
    if (!is_directory(path)) throw invalid_argument("The registered Pi project is not a directory.", { project_path: path });
    if (bound_cwd != null && bound_cwd !== path) {
      throw invalid_argument("The registered Pi project cwd no longer matches the session binding.");
    }
    return path;
  }

  resolve_pi_submission(operation_type: string, operation_id: string, chat_id: string | null,
    project_id: string | null, cwd?: string | null): [string, string, string] {
    let path: string;
    if (operation_type === "start_chat") {
      if (chat_id !== null) throw invalid_argument("pi_rpc start_chat creates a new session; omit chat_id.");
      if (!project_id) throw invalid_argument("codex_submit_task start_chat requires project_id");
      chat_id = "pi:" + operation_id;
      path = this.registered_pi_project_path(project_id);
    } else {
      if (!chat_id) throw invalid_argument("codex_submit_task send_message requires chat_id");
      const origin = chat_id.startsWith("pi:") ? this.ctx.storage.get_operation(chat_id.slice(3)) : null;
      if (!origin || origin.thread_id !== chat_id || origin.operation_type !== "start_chat"
          || operation_request_from_row(origin).runner !== "pi_rpc") throw thread_not_found(chat_id);
      if (!OPERATION_TERMINAL_STATUSES.has(origin.status)) throw busy(chat_id, String(origin.status));
      if (!origin.turn_id) throw invalid_argument("The Pi session has no accepted prompt.", { chat_id });
      if (project_id && project_id !== origin.project_id) {
        throw invalid_argument("The Pi session belongs to a different project.", { chat_id });
      }
      project_id = String(origin.project_id);
      path = this.registered_pi_project_path(project_id, String(origin.cwd || ""));
    }
    if (cwd && path_key(cwd) !== path_key(path)) {
      throw invalid_argument("Pi cwd must match the session project path.", { project_path: path });
    }
    return [chat_id, project_id, path];
  }

  check_bound_dispatch(operation: Payload, payload: Payload): void {
    const { catalog, storage } = this.ctx;
    const { project_id, cwd, operation_type: kind } = operation;
    catalog.require_recorded_project(project_id, cwd);
    if ((payload.project_id != null && payload.project_id !== project_id)
        || (payload.cwd != null && payload.cwd !== cwd)
        || (payload._resolved_project_path != null && payload._resolved_project_path !== cwd)) {
      throw invalid_argument("The queued task target no longer matches its binding.");
    }
    let thread_id = operation.thread_id;
    if (payload.runner === "pi_rpc") {
      if (payload.chat_id !== thread_id) throw invalid_argument("The queued Pi session target changed.");
      if (kind === "send_message") {
        this.resolve_pi_submission(kind, operation.operation_id, thread_id, project_id, cwd);
      }
      return;
    }
    if (payload._resolved_thread_id != null && payload._resolved_thread_id !== thread_id) {
      throw invalid_argument("The queued task thread no longer matches its binding.");
    }
    if (kind === "fork_thread") thread_id = required_string(payload, "source_thread_id");
    else if (kind === "review_start") {
      const source = payload._review_source_thread_id || payload.thread_id;
      if (source) this.ctx.reviews.require_source_binding(operation.operation_id, source, project_id, cwd);
      return;
    } else if (kind === "steer_turn") {
      if (thread_id !== payload.thread_id || operation.turn_id !== payload.expected_turn_id) {
        throw invalid_argument("The queued steer target changed.");
      }
    } else if (kind === "send_message" || kind === "execute_plan") {
      if (!thread_id || payload.chat_id !== thread_id) throw invalid_argument("The queued continuation target changed.");
      if (kind === "execute_plan" && payload.workflow_id) {
        const workflow = storage.get_workflow(payload.workflow_id);
        if (!workflow || workflow.thread_id !== thread_id || workflow.project_id !== project_id) {
          throw invalid_argument("The queued workflow target changed.");
        }
      }
    }
    if (thread_id) catalog.require_bound_thread(thread_id, project_id, cwd);
  }

  require_same_submission(operation: Payload, runner: string, operation_type: string, args: Payload, resolved_pi_cwd?: string | null): void {
    const request = operation_request_from_row(operation);
    if ((request.runner ?? "codex_app_server") !== runner) {
      throw invalid_argument("This client_request_id already belongs to a different runner.");
    }
    const changed = (key: string) => (args[key] ?? null) !== (request[key] ?? null);
    if (this.ctx.config.bound_projects !== null) {
      this.check_bound_dispatch(operation, request);
      if (operation_type === "start_chat" && !args.project_id) throw invalid_argument("A bound start_chat target is required.");
      if (args.project_id != null && args.project_id !== operation.project_id) {
        throw invalid_argument("This client request ID belongs to a different project.");
      }
      if ((request.original_operation_type ?? operation.operation_type) !== operation_type
          || ["thread_id", "expected_turn_id", "source_thread_id", "workflow_id"].some(changed)
          || (operation_type === "send_message" && args.chat_id !== operation.thread_id)
          || (operation_type === "execute_plan" && args.chat_id != null && args.chat_id !== operation.thread_id)) {
        throw invalid_argument("This client request ID belongs to a different task target.");
      }
    }
    if (runner !== "pi_rpc") return;
    const chat = optional_string(args.chat_id);
    const project = optional_string(args.project_id);
    const same = operation_type === "start_chat"
      ? chat === null && project === operation.project_id
      : chat === operation.thread_id && (project == null || project === operation.project_id);
    if (operation.operation_type !== operation_type || !same
        || (resolved_pi_cwd != null && resolved_pi_cwd !== operation.cwd)
        || (args.cwd && path_key(args.cwd) !== path_key(operation.cwd))) {
      throw invalid_argument("This client request ID belongs to a different Pi operation or project.");
    }
    if (PI_SELECTION_FIELDS.some(changed)) throw invalid_argument("This client request ID belongs to a different Pi selection.");
  }
}
