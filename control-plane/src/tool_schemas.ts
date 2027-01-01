import {
  GUIDE_VERSION, build_agent_contract, compact_tools_list_contract, tool_metadata, type ToolName,
} from "./agent_contract.js";
import { VERSION, bounded_optional_text, canonical_json, sha256, type Payload } from "./common.js";
import { invalid_argument } from "./errors.js";
import { GENERIC_OUTPUT_SCHEMA } from "./protocol.js";
import { ACTIVE_QUEUE_STATUSES } from "./statuses.js";

const CONTRACT_VERSION = "1";
export const SERVER_NAME = "codex-control-plane-mcp";

export const WORKER_COMMAND_TOOLS = new Set<string>([
  "codex_answer_pending_interaction",
  "codex_archive_thread",
  "codex_get_runtime_capabilities",
  "codex_interrupt_turn",
  "codex_restart_app_server",
  "codex_start_thread_compaction",
  "codex_unarchive_thread",
] satisfies ToolName[]);

export const CLIENT_MODE_COMPATIBILITY_WRITE_TOOLS = new Set<string>([
  "codex_execute_plan",
  "codex_send_message",
  "codex_start_chat",
] satisfies ToolName[]);

export const COMPATIBILITY_TOOLS = new Set<string>([
  "codex_analyze_issue",
  "codex_execute_plan",
  "codex_get_app_server_status",
  "codex_get_chat",
  "codex_get_chat_status",
  "codex_get_diagnostic_logs",
  "codex_get_turn_status",
  "codex_list_active_chats",
  "codex_list_project_chats",
  "codex_list_projects",
  "codex_restart_app_server",
  "codex_search_chats",
  "codex_send_message",
  "codex_start_chat",
] satisfies ToolName[]);

interface InputSchema {
  type: "object";
  required?: string[];
  properties: Record<string, Payload>;
  additionalProperties: false;
}

function schema<P extends Record<string, Payload>>(properties: P, required?: (keyof P & string)[]): InputSchema {
  return { type: "object", ...(required ? { required } : {}), properties, additionalProperties: false };
}

const optionalString = { type: ["string", "null"], default: null };
const nonemptyString = { type: "string", minLength: 1 };
const messageChars = { type: "integer", minimum: 500, maximum: 200000, default: 8000 };
const startTimeout = { type: "integer", minimum: 1, maximum: 7200, default: 300 };
const commandTimeout = { type: "integer", minimum: 1, maximum: 120, default: 30 };

const INPUT_SCHEMAS: Record<ToolName, InputSchema> = {
  codex_list_projects: schema({
    compact: { type: "boolean", default: true },
    limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
    refresh: { type: "boolean", default: false },
    include_private_details: { type: "boolean", default: false },
    roots: { type: "array", items: { type: "string" }, default: [] },
  }),
  codex_list_project_chats: schema({
    project_id: nonemptyString,
    include_archived: { type: "boolean", default: false },
    limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    cursor: optionalString,
    include_preview: { type: "boolean", default: false },
    title_max_chars: { type: "integer", minimum: 20, maximum: 2000, default: 160 },
    preview_max_chars: { type: "integer", minimum: 20, maximum: 4000, default: 200 },
  }, ["project_id"]),
  codex_list_active_chats: schema({
    project_id: optionalString,
    include_waiting_for_user: { type: "boolean", default: true },
    include_waiting_for_approval: { type: "boolean", default: true },
    include_running: { type: "boolean", default: true },
    active_window_minutes: { type: "integer", minimum: 1, maximum: 1440, default: 120 },
    include_evidence: { type: "boolean", default: false },
    title_max_chars: { type: "integer", minimum: 20, maximum: 2000, default: 160 },
  }),
  codex_search_chats: schema({
    query: { type: "string", minLength: 1, maxLength: 1000 },
    match_mode: { type: "string", enum: ["auto", "all_terms", "any_term", "phrase"], default: "auto" },
    project_id: optionalString,
    include_archived: { type: "boolean", default: false },
    limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    cursor: optionalString,
    include_snippets: { type: "boolean", default: true },
    snippets_per_chat: { type: "integer", minimum: 0, maximum: 5, default: 2 },
    snippet_max_chars: { type: "integer", minimum: 80, maximum: 1000, default: 240 },
    refresh_index: { type: "boolean", default: true },
    index_time_budget_seconds: { type: "integer", minimum: 1, maximum: 60, default: 8 },
  }, ["query"]),
  codex_get_chat_status: schema({
    chat_id: nonemptyString,
    project_id: optionalString,
    preview_max_chars: { type: "integer", minimum: 20, maximum: 4000, default: 300 },
  }, ["chat_id"]),
  codex_get_chat: schema({
    chat_id: nonemptyString,
    project_id: optionalString,
    range: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["all", "last_messages", "last_turns", "time_range", "line_range", "token_budget"],
          default: "last_messages",
        },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 50 },
        from: { type: ["string", "null"], default: null },
        to: { type: ["string", "null"], default: null },
        token_budget: { type: "integer", minimum: 1000, maximum: 200000, default: 12000 },
      },
      additionalProperties: false,
    },
    include_tool_calls: { type: "boolean", default: false },
    include_tool_outputs: { type: "boolean", default: false },
    include_command_outputs: { type: "boolean", default: false },
    include_reasoning: { type: "boolean", default: false },
    include_metadata: { type: "boolean", default: true },
    include_items: { type: "boolean", default: false },
    tail_max_messages: { type: "integer", minimum: 1, maximum: 1000, default: 80 },
    tail_max_chars: { type: "integer", minimum: 1000, maximum: 200000, default: 30000 },
    force_refresh_summary: { type: "boolean", default: false },
    response_budget_chars: { type: "integer", minimum: 2000, maximum: 300000, default: 50000 },
    format: { type: "string", enum: ["structured", "markdown", "compact"], default: "structured" },
  }, ["chat_id"]),
  codex_send_message: schema({
    chat_id: nonemptyString,
    project_id: optionalString,
    message: { type: "string", minLength: 1, maxLength: 200000 },
    mode: { type: "string", enum: ["normal", "command", "append_context"], default: "normal" },
    timeout_seconds: startTimeout,
    first_message_timeout_seconds: {
      type: "integer",
      minimum: 0,
      maximum: 600,
      default: 0,
      description: "Deprecated and ignored. This tool now returns immediately after turn/start; use codex_get_turn_status for messages.",
    },
    first_message_max_chars: messageChars,
    approval_policy: {
      type: ["string", "null"],
      enum: ["never", "on-request", "on-failure", "untrusted", "respect_existing", "never_auto_approve", null],
      default: null,
    },
    collaboration_mode: { type: ["string", "null"], enum: ["default", "plan", null], default: null },
    sandbox: {
      type: ["string", "null"],
      enum: ["danger-full-access", "workspace-write", "read-only", "respect_existing", null],
      default: null,
    },
  }, ["chat_id", "message"]),
  codex_start_chat: schema({
    project_id: nonemptyString,
    message: { type: "string", minLength: 1, maxLength: 200000 },
    title: optionalString,
    cwd: optionalString,
    model: optionalString,
    sandbox: {
      type: ["string", "null"],
      enum: ["read-only", "workspace-write", "danger-full-access", null],
      default: null,
    },
    approval_policy: { type: ["string", "null"], enum: ["never", "on-request", "on-failure", "untrusted", null], default: null },
    collaboration_mode: { type: ["string", "null"], enum: ["default", "plan", null], default: null },
    timeout_seconds: startTimeout,
    first_message_timeout_seconds: {
      type: "integer",
      minimum: 0,
      maximum: 600,
      default: 0,
      description: "Deprecated and ignored. This tool now returns immediately after turn/start; use codex_get_turn_status for messages.",
    },
    first_message_max_chars: messageChars,
  }, ["project_id", "message"]),
  codex_start_plan_workflow: schema({
    project_id: nonemptyString,
    message: { type: "string", minLength: 1, maxLength: 200000 },
    title: optionalString,
    cwd: optionalString,
    model: optionalString,
    sandbox: {
      type: ["string", "null"],
      enum: ["read-only", "workspace-write", "danger-full-access", null],
      default: null,
    },
    approval_policy: { type: ["string", "null"], enum: ["never", "on-request", "on-failure", "untrusted", null], default: null },
    client_request_id: optionalString,
    goal: {
      type: ["string", "null"],
      default: null,
      description: "Optional explicit Codex thread goal objective mirrored through app-server thread/goal/set after the workflow thread exists.",
    },
    goal_token_budget: { type: ["integer", "null"], minimum: 1, maximum: 10000000, default: null },
    goal_completion_action: {
      type: ["string", "null"],
      enum: ["clear", "set_complete", "leave", null],
      default: "clear",
      description: "What MCP should do with its managed Codex thread goal after workflow completion.",
    },
    goal_completion_objective: {
      type: ["string", "null"],
      default: null,
      description: "Optional objective used when goal_completion_action is set_complete.",
    },
    timeout_seconds: startTimeout,
    first_message_timeout_seconds: {
      type: "integer",
      minimum: 0,
      maximum: 600,
      default: 0,
      description: "Deprecated and ignored. Workflow start returns after turn/start; poll codex_get_workflow_status for plan readiness.",
    },
    first_message_max_chars: messageChars,
  }, ["project_id", "message"]),
  codex_start_review_workflow: schema({
    thread_id: optionalString,
    project_id: optionalString,
    cwd: optionalString,
    target_type: { type: "string", enum: ["uncommitted_changes", "base_branch", "commit", "custom"] },
    base_branch: optionalString,
    commit_sha: optionalString,
    commit_title: optionalString,
    instructions: { type: ["string", "null"], default: null, maxLength: 200000 },
    delivery: { type: ["string", "null"], enum: ["inline", "detached", null], default: null },
    client_request_id: optionalString,
    model: optionalString,
    sandbox: {
      type: ["string", "null"],
      enum: ["read-only", "workspace-write", "danger-full-access", null],
      default: null,
    },
    approval_policy: { type: ["string", "null"], enum: ["never", "on-request", "on-failure", "untrusted", null], default: null },
    timeout_seconds: startTimeout,
    first_message_max_chars: messageChars,
  }, ["target_type"]),
  codex_get_workflow_status: schema({
    workflow_id: nonemptyString,
    last_messages: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    message_max_chars: messageChars,
    include_events: { type: "boolean", default: true },
    refresh_live: {
      type: "boolean",
      default: false,
      description: "Reserved explicit live refresh flag. Default polling is passive.",
    },
    refresh_live_goal: {
      type: "boolean",
      default: false,
      description: "Best-effort live thread/goal sync. Defaults to false so frequent workflow polling stays passive and cannot create app-server requests.",
    },
  }, ["workflow_id"]),
  codex_adopt_workflow_plan: schema({
    workflow_id: nonemptyString,
    candidate_turn_id: nonemptyString,
    candidate_plan_hash: nonemptyString,
    client_request_id: optionalString,
    adoption_note: { type: ["string", "null"], default: null, maxLength: 4000 },
    message_max_chars: messageChars,
  }, ["workflow_id", "candidate_turn_id", "candidate_plan_hash"]),
  codex_approve_plan: schema({
    workflow_id: nonemptyString,
    client_request_id: {
      type: ["string", "null"],
      default: null,
      description: "Stable retry idempotency key for workflow approval/execution.",
    },
    message: { type: ["string", "null"], default: "Implement the plan." },
    output_schema: {
      type: ["object", "null"],
      default: null,
      additionalProperties: true,
      description: "Optional JSON Schema passed to app-server outputSchema for the execution turn final assistant message.",
    },
    approval_policy: {
      type: ["string", "null"],
      enum: ["never", "on-request", "on-failure", "untrusted", "respect_existing", "never_auto_approve", null],
      default: null,
    },
    sandbox: {
      type: ["string", "null"],
      enum: ["danger-full-access", "workspace-write", "read-only", "respect_existing", null],
      default: null,
    },
    timeout_seconds: startTimeout,
    first_message_max_chars: messageChars,
  }, ["workflow_id"]),
  codex_preflight_project_run: schema({
    project_id: optionalString,
    cwd: optionalString,
    model: optionalString,
    sandbox: { type: ["string", "null"], enum: ["read-only", "workspace-write", "danger-full-access", null], default: null },
    approval_policy: { type: ["string", "null"], enum: ["never", "on-request", "on-failure", "untrusted", null], default: null },
    workflow_kind: { type: ["string", "null"], enum: ["plan", "write", "review", null], default: "plan" },
    live_probe: { type: "boolean", default: false },
    timeout_seconds: { type: "integer", minimum: 1, maximum: 300, default: 30 },
  }),
  codex_get_turn_status: schema({
    turn_id: nonemptyString,
    thread_id: optionalString,
    last_messages: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    message_max_chars: messageChars,
    progress_events: { type: "integer", minimum: 0, maximum: 100, default: 10 },
    progress_max_chars: { type: "integer", minimum: 200, maximum: 20000, default: 2000 },
  }, ["turn_id"]),
  codex_execute_plan: schema({
    workflow_id: optionalString,
    chat_id: optionalString,
    project_id: optionalString,
    client_request_id: optionalString,
    message: { type: ["string", "null"], default: "Implement the plan." },
    output_schema: {
      type: ["object", "null"],
      default: null,
      additionalProperties: true,
      description: "Optional JSON Schema passed to app-server outputSchema for the execution turn final assistant message.",
    },
    force: { type: "boolean", default: false },
    timeout_seconds: startTimeout,
    first_message_timeout_seconds: {
      type: "integer",
      minimum: 0,
      maximum: 600,
      default: 0,
      description: "Deprecated and ignored. Plan execution returns after turn/start; poll codex_get_workflow_status or codex_get_turn_status.",
    },
    first_message_max_chars: messageChars,
    approval_policy: {
      type: ["string", "null"],
      enum: ["never", "on-request", "on-failure", "untrusted", "respect_existing", "never_auto_approve", null],
      default: null,
    },
    sandbox: {
      type: ["string", "null"],
      enum: ["danger-full-access", "workspace-write", "read-only", "respect_existing", null],
      default: null,
    },
  }),
  codex_submit_task: schema({
    operation_type: { type: "string", enum: ["start_chat", "send_message", "execute_plan", "steer_turn", "fork_thread"] },
    worker_admission: {
      type: "string", enum: ["require_compatible", "existing_only"],
      description: "Require a live compatible worker for new work, or only look up an existing client_request_id. Omit to allow offline queueing.",
    },
    runner: {
      type: "string",
      enum: ["codex_app_server", "pi_rpc"],
      default: "codex_app_server",
      description: "pi_rpc is opt-in, uses native Pi tools in a registered project, and supports start_chat and send_message.",
    },
    client_request_id: {
      type: ["string", "null"],
      default: null,
      description: "Stable retry idempotency key. If omitted, MCP creates a new operation and relies on prompt deduplication to prevent active duplicate turns.",
    },
    agent_id: {
      type: ["string", "null"],
      default: null,
      description: "Optional orchestrator/agent id used by the central worker scheduler for per-agent limits.",
    },
    resource_keys: {
      type: ["array", "null"],
      default: null,
      description: "Optional write-scope keys. Disjoint keys allow parallel workspace-write/danger-full-access turns in the same project.",
      items: { type: "string", minLength: 1, maxLength: 300 },
      maxItems: 50,
    },
    priority: { type: "string", enum: ["low", "normal", "high"], default: "normal" },
    estimated_cost_class: { type: "string", enum: ["light", "normal", "heavy"], default: "normal" },
    thread_mode: {
      type: ["string", "null"],
      enum: ["new_thread", "continue_thread", "auto", null],
      default: null,
      description: "Explicit thread intent. Defaults to new_thread for start_chat and continue_thread for send_message/execute_plan.",
    },
    dedup_policy: {
      type: ["string", "null"],
      enum: ["idempotency_only", "active_prompt_guard", "allow_parallel_with_resource_keys", null],
      default: null,
      description: "Controls prompt duplicate handling without changing client_request_id idempotency.",
    },
    allow_historical_continuation: {
      type: "boolean",
      default: false,
      description: "Opt-in only. Allows fuzzy duplicate matching to continue a completed historical thread.",
    },
    project_id: {
      type: ["string", "null"],
      default: null,
      description: "Project reference for start_chat and other project-scoped operations. Prefer the canonical projectId returned by codex_list_projects; the listed project name or full project path are also accepted and canonicalized before durable writes.",
    },
    chat_id: optionalString,
    thread_id: {
      type: ["string", "null"],
      default: null,
      description: "Required for operation_type='steer_turn'. Target thread that owns the active turn.",
    },
    source_thread_id: {
      type: ["string", "null"],
      default: null,
      description: "Required for operation_type='fork_thread'. Source thread to fork from.",
    },
    expected_turn_id: {
      type: ["string", "null"],
      default: null,
      description: "Required for operation_type='steer_turn'. Active turn id precondition passed to Codex app-server.",
    },
    workflow_id: optionalString,
    message: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 200000,
      default: null,
      description: "Required for all operation types except fork_thread. For fork_thread, omit it for fork-only or provide it to start the first turn in the forked thread.",
    },
    input_items: {
      type: ["array", "null"],
      default: null,
      maxItems: 10,
      description: "Optional image inputs appended to the text message for operation types that start a new turn. Supports image URL and localImage file path items only.",
      items: {
        oneOf: [
          {
            type: "object",
            required: ["type", "url"],
            properties: {
              type: { type: "string", enum: ["image"] },
              url: { type: "string", minLength: 1, maxLength: 8192 },
              detail: { type: ["string", "null"], enum: ["auto", "low", "high", "original", null], default: "auto" },
            },
            additionalProperties: false,
          },
          {
            type: "object",
            required: ["type", "path"],
            properties: {
              type: { type: "string", enum: ["localImage"] },
              path: { type: "string", minLength: 1 },
              detail: { type: ["string", "null"], enum: ["auto", "low", "high", "original", null], default: "auto" },
            },
            additionalProperties: false,
          },
        ],
      },
    },
    title: optionalString,
    cwd: optionalString,
    model: {
      type: ["string", "null"],
      minLength: 1,
      default: null,
      description: "Optional Codex model ID for a new or resumed thread. Omit to keep the existing behavior.",
    },
    reasoning_effort: {
      type: ["string", "null"],
      default: null,
      description: "Optional Codex reasoning effort for operations that start a turn. Support varies by model.",
    },
    provider: {
      type: ["string", "null"],
      minLength: 1,
      description: "Native Pi provider for pi_rpc. Supply together with model_id.",
    },
    model_id: {
      type: ["string", "null"],
      minLength: 1,
      description: "Native Pi model ID for pi_rpc. Supply together with provider.",
    },
    thinking_level: {
      type: ["string", "null"],
      enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max", null],
      description: "Native Pi thinking level for pi_rpc. The selected model must support it.",
    },
    fork_config: {
      type: ["object", "null"], default: null, additionalProperties: false,
      properties: { model_reasoning_effort: { type: "string" }, model_reasoning_summary: { type: "string" } },
    },
    ephemeral: { type: "boolean", default: false },
    output_schema: {
      type: ["object", "null"],
      default: null,
      additionalProperties: true,
      description: "Optional JSON Schema passed to app-server outputSchema for this turn final assistant message.",
    },
    collaboration_mode: { type: ["string", "null"], enum: ["default", "plan", null], default: null },
    approval_policy: {
      type: ["string", "null"],
      enum: ["never", "on-request", "on-failure", "untrusted", "respect_existing", "never_auto_approve", null],
      default: null,
    },
    sandbox: {
      type: ["string", "null"],
      enum: ["read-only", "workspace-write", "danger-full-access", "respect_existing", null],
      default: null,
    },
    force: { type: "boolean", default: false },
    timeout_seconds: {
      type: "integer",
      minimum: 1,
      default: 300,
      description: "Pi turn deadline, or Codex startup timeout (up to 7200 seconds for Codex).",
    },
    first_message_max_chars: messageChars,
  }, ["operation_type"]),
  codex_get_operation_status: schema({
    operation_id: nonemptyString,
    include_controls: { type: "boolean", default: false, description: "Include bounded delivery receipts for controls on this attempt." },
    steer_operation_id: { type: "string", minLength: 1, description: "Select only this steer of the requested operation." },
    last_messages: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    message_max_chars: messageChars,
    progress_events: { type: "integer", minimum: 0, maximum: 100, default: 10 },
    progress_max_chars: { type: "integer", minimum: 200, maximum: 20000, default: 2000 },
    include_events: { type: "boolean", default: false },
  }, ["operation_id"]),
  codex_list_pending_interactions: schema({
    thread_id: optionalString,
    turn_id: optionalString,
    operation_id: optionalString,
    workflow_id: optionalString,
    status: {
      type: ["string", "null"],
      enum: ["pending", "answered", "auto_declined", "expired", "failed", "orphaned_after_app_server_exit", null],
      default: "pending",
    },
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  }),
  codex_answer_pending_interaction: schema({
    interaction_id: nonemptyString,
    decision: { type: ["string", "null"], enum: ["accept", "acceptForSession", "decline", "cancel", null], default: null },
    decision_payload: { type: ["object", "null"], default: null },
    answers: { type: ["object", "null"], default: null },
    action: { type: ["string", "null"], enum: ["accept", "decline", "cancel", null], default: null },
    content: { type: ["object", "null"], default: null },
    permissions: { type: ["object", "null"], default: null },
    scope: { type: ["string", "null"], enum: ["turn", "session", null], default: "turn" },
    strict_auto_review: { type: ["boolean", "null"], default: null },
    raw_response: { type: ["object", "null"], default: null },
  }, ["interaction_id"]),
  codex_interrupt_turn: schema({
    thread_id: optionalString,
    turn_id: optionalString,
    operation_id: optionalString,
    workflow_id: optionalString,
    timeout_seconds: commandTimeout,
  }),
  codex_archive_thread: schema({
    thread_id: nonemptyString,
    project_id: optionalString,
    timeout_seconds: commandTimeout,
    refresh_catalog: { type: "boolean", default: true },
  }, ["thread_id"]),
  codex_unarchive_thread: schema({
    thread_id: nonemptyString,
    project_id: optionalString,
    timeout_seconds: commandTimeout,
    refresh_catalog: { type: "boolean", default: true },
  }, ["thread_id"]),
  codex_start_thread_compaction: schema({
    thread_id: nonemptyString,
    project_id: optionalString,
    timeout_seconds: commandTimeout,
  }, ["thread_id"]),
  codex_get_thread_compaction_status: schema({
    action_id: nonemptyString,
    include_events: { type: "boolean", default: false },
  }, ["action_id"]),
  codex_get_worker_status: schema({
    runner: { type: "string", enum: ["codex_app_server", "pi_rpc"], default: "codex_app_server" },
    include_recent_commands: { type: "boolean", default: false },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  }),
  codex_get_queue_status: schema({
    status: {
      type: ["string", "null"],
      enum: ["queued", ...ACTIVE_QUEUE_STATUSES, "completed", "failed", "blocked", null],
      default: null,
    },
    limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
  }),
  codex_get_concurrency_status: schema({
    include_locks: { type: "boolean", default: true },
    limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
  }),
  codex_get_worker_command_status: schema({
    command_id: nonemptyString,
    include_result: { type: "boolean", default: true },
    max_result_chars: { type: "integer", minimum: 0, maximum: 200000, default: 12000 },
  }, ["command_id"]),
  codex_restart_app_server: schema({
    start_after_restart: { type: "boolean", default: true },
    timeout_seconds: commandTimeout,
    force: { type: "boolean", default: false },
  }),
  codex_get_app_server_status: schema({
    include_recent_events: { type: "boolean", default: false },
  }),
  codex_get_runtime_capabilities: schema({
    refresh: { type: "boolean", default: false },
    cwd: optionalString,
    timeout_seconds: { type: "integer", minimum: 1, maximum: 30, default: 2 },
    include_models: { type: "boolean", default: true },
    include_hooks: { type: "boolean", default: true },
    include_skills: { type: "boolean", default: true },
    include_account: { type: "boolean", default: true },
  }),
  codex_health_summary: schema({
    operation_id: optionalString,
    workflow_id: optionalString,
    thread_id: optionalString,
    turn_id: optionalString,
    action_id: optionalString,
    command_id: optionalString,
    since_minutes: { type: "integer", minimum: 1, maximum: 10080, default: 120 },
    stale_after_minutes: { type: "integer", minimum: 1, maximum: 10080, default: 30 },
    include_recent_errors: { type: "boolean", default: true },
    max_recent_errors: { type: "integer", minimum: 0, maximum: 50, default: 5 },
  }),
  codex_get_agent_contract: schema({
    detail: { type: "string", enum: ["compact", "full"], default: "compact" },
    client_type: { type: ["string", "null"], default: null, maxLength: 100 },
    include_examples: { type: "boolean", default: false },
  }),
  codex_collect_diagnostics: schema({
    operation_id: optionalString,
    workflow_id: optionalString,
    thread_id: optionalString,
    turn_id: optionalString,
    since_minutes: { type: "integer", minimum: 1, maximum: 10080, default: 120 },
    include_logs: { type: "boolean", default: false },
    log_limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
    event_limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    include_timeline: { type: "boolean", default: true },
    timeline_limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    refresh_catalog: { type: "boolean", default: false },
  }),
  codex_get_diagnostic_logs: schema({
    source: { type: "string", enum: ["all", "mcp_log", "app_server_events"], default: "all" },
    workflow_id: optionalString,
    thread_id: optionalString,
    turn_id: optionalString,
    process_generation: { type: ["integer", "null"], default: null },
    since_minutes: { type: "integer", minimum: 1, maximum: 10080, default: 120 },
    severity: { type: ["string", "null"], enum: ["debug", "info", "warning", "error", "critical", null], default: null },
    limit: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
    max_line_chars: { type: "integer", minimum: 200, maximum: 20000, default: 4000 },
    include_payload: { type: "boolean", default: false },
  }),
  codex_analyze_issue: schema({
    problem_text: optionalString,
    operation_id: optionalString,
    workflow_id: optionalString,
    thread_id: optionalString,
    turn_id: optionalString,
    action_id: optionalString,
    command_id: optionalString,
    since_minutes: { type: "integer", minimum: 1, maximum: 10080, default: 120 },
    include_evidence: { type: "boolean", default: true },
    record: { type: "boolean", default: false },
  }),
  codex_repair_issue: schema({
    action: {
      type: "string",
      enum: [
        "recover_stale_operations",
        "refresh_catalog_and_history",
        "reconcile_workflow_from_thread",
        "retry_workflow_with_runtime_policy",
        "refresh_catalog_and_kb",
        "mark_orphaned_after_exit",
        "restart_app_server_idle",
        "force_restart_app_server",
        "mark_stale_turns_orphaned",
        "expire_stale_pending_interactions",
        "refresh_catalog",
        "rebuild_search_index",
        "validate_paths_and_config",
        "interrupt_turn",
        "cleanup_prompt_submissions",
      ],
    },
    diagnosis_id: optionalString,
    thread_id: optionalString,
    turn_id: optionalString,
    operation_id: optionalString,
    workflow_id: optionalString,
    client_request_id: optionalString,
    reason: { type: ["string", "null"], default: null, maxLength: 4000 },
    sandbox: { type: ["string", "null"], enum: ["read-only", "workspace-write", "danger-full-access", null], default: null },
    approval_policy: { type: ["string", "null"], enum: ["never", "on-request", "on-failure", "untrusted", null], default: null },
    dry_run: { type: "boolean", default: true },
    force: { type: "boolean", default: false },
    stale_after_minutes: { type: "integer", minimum: 1, maximum: 10080, default: 30 },
    older_than_days: { type: "integer", minimum: 1, maximum: 3650, default: 30 },
    timeout_seconds: commandTimeout,
  }, ["action"]),
};

const names = Object.keys(INPUT_SCHEMAS) as ToolName[];
export const STABLE_TOOLS = new Set<string>(names.filter(name => !COMPATIBILITY_TOOLS.has(name)));
export const TOOLS = names.map(name => {
  const { description, ...hints } = tool_metadata(name);
  return {
    name,
    description,
    inputSchema: INPUT_SCHEMAS[name],
    annotations: {
      contractGroup: STABLE_TOOLS.has(name) ? "stable" : "compatibility",
      codexMcp: { guideVersion: GUIDE_VERSION, ...hints },
    },
    outputSchema: GENERIC_OUTPUT_SCHEMA,
  };
});

export function tool_surface_hash(): string {
  const surface = TOOLS.map(({ name, description, inputSchema, outputSchema, annotations }) => ({
    name, description, inputSchema, outputSchema, ...annotations,
  }));
  surface.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return sha256(canonical_json(surface));
}

function guide_options() {
  return { contract_version: CONTRACT_VERSION, tool_surface_hash: tool_surface_hash() };
}

export function tools_list_payload() {
  return { tools: TOOLS, ...compact_tools_list_contract(guide_options()) };
}

export function contract_version_block({ generated_at }: { generated_at: string }) {
  const guide = build_agent_contract(guide_options());
  return {
    serverName: SERVER_NAME,
    serverVersion: VERSION,
    contractVersion: CONTRACT_VERSION,
    toolSurfaceHash: guide.toolSurfaceHash,
    guideVersion: GUIDE_VERSION,
    guideHash: guide.guideHash,
    recommendedStartupFlow: guide.recommendedStartupFlow,
    recommendedStartupTool: guide.recommendedStartupTool,
    recommendedPrimaryWriteTool: guide.recommendedPrimaryWriteTool,
    stableToolCount: STABLE_TOOLS.size,
    compatibilityToolCount: COMPATIBILITY_TOOLS.size,
    stableTools: [...STABLE_TOOLS].sort(),
    compatibilityTools: [...COMPATIBILITY_TOOLS].sort(),
    generatedAt: generated_at,
  };
}

export function codex_get_agent_contract(args: Payload) {
  const detail = String(args.detail || "compact");
  if (!["compact", "full"].includes(detail)) throw invalid_argument("detail must be compact or full", { detail });
  const contract = build_agent_contract({
    ...guide_options(),
    detail,
    client_type: bounded_optional_text(args.client_type, "client_type", 100),
    include_examples: Boolean(args.include_examples),
  });
  return {
    ok: true,
    agentContract: contract,
    guideVersion: contract.version,
    guideHash: contract.guideHash,
    recommendedStartupTool: contract.recommendedStartupTool,
    recommendedPrimaryWriteTool: contract.recommendedPrimaryWriteTool,
    statusContract: { surface: "codex_get_agent_contract", passiveRead: true, mayStartTurn: false },
  };
}
