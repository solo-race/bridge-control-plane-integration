import { canonical_json, sha256, type Payload } from "./common.js";

export const GUIDE_VERSION = "codex-mcp-agent-guide/v1";

interface ToolContract {
  role: "read_only" | "primary_write" | "poll_status" | "workflow" | "diagnostics" | "lifecycle" | "compatibility";
  description: string;
  nextTools: string[];
  avoidWhen?: string[];
  idempotency?: "recommended" | "required";
  passiveRead?: boolean;
  mayStartTurn?: boolean;
}

// Descriptions and agent hints live together: a change to either is a change
// to the advertised tool surface, even when the input schema is unchanged.
const TOOL_CONTRACT = {
  codex_list_projects: {
    role: "read_only",
    description: "List known Codex projects from registry, hook history, transcripts, and cached Codex state. Use this before preflight or submit when you need a project reference; later tools accept projectId, project name, or project path and return canonical projectId. Next call codex_preflight_project_run for a concrete project.",
    nextTools: ["codex_preflight_project_run", "codex_list_project_chats", "codex_submit_task"],
    passiveRead: true,
  },
  codex_list_project_chats: {
    role: "read_only",
    description: "List chats for one project from the bounded read model. Use this to find existing threads before continuation or review. Next call codex_get_chat_status, codex_get_chat, or codex_submit_task.",
    nextTools: ["codex_get_chat_status", "codex_get_chat", "codex_submit_task"],
    passiveRead: true,
  },
  codex_list_active_chats: {
    role: "read_only",
    description: "List chats that look active from tracked, hook, transcript, or cached evidence. Use this for operator inspection, not for creating retries. Next call codex_get_turn_status or codex_get_operation_status when ids are available.",
    nextTools: ["codex_get_turn_status", "codex_get_operation_status"],
    passiveRead: true,
  },
  codex_search_chats: {
    role: "read_only",
    description: "Search chat history through the MCP-owned index and safe fallback sources. Use this for discovery or recovery when ids were lost. Do not use search results as proof that a turn is still active.",
    nextTools: ["codex_get_chat_status", "codex_get_chat", "codex_get_turn_status"],
    passiveRead: true,
  },
  codex_get_chat_status: {
    role: "read_only",
    description: "Read lightweight chat status and safe previews. Use this to inspect a known thread without starting live work. Next call codex_get_chat for content or codex_submit_task for a new operation.",
    nextTools: ["codex_get_chat", "codex_submit_task"],
    passiveRead: true,
  },
  codex_get_chat: {
    role: "read_only",
    description: "Read bounded chat content from hook history, transcripts, or legacy fallback. Use this for context recovery and final report inspection. It is not a write path and should not trigger retries.",
    nextTools: ["codex_get_chat_status", "codex_submit_task"],
    passiveRead: true,
  },
  codex_send_message: {
    role: "compatibility",
    description: "Compatibility write for sending a message to an existing Codex thread. Prefer codex_submit_task with operation_type='send_message' for durable long work. In client mode this delegates to the durable queue.",
    nextTools: ["codex_submit_task", "codex_get_operation_status"],
    avoidWhen: ["Use codex_submit_task for new automation and retry-safe writes."],
    mayStartTurn: true,
    idempotency: "recommended",
  },
  codex_start_chat: {
    role: "compatibility",
    description: "Compatibility write for starting a new Codex chat. Prefer codex_submit_task with operation_type='start_chat' for durable long work. In client mode this delegates to the durable queue.",
    nextTools: ["codex_submit_task", "codex_get_operation_status"],
    avoidWhen: ["Use codex_submit_task for new automation and retry-safe writes."],
    mayStartTurn: true,
    idempotency: "recommended",
  },
  codex_start_plan_workflow: {
    role: "workflow",
    description: "Start a durable Plan Mode workflow and return workflowId immediately. Use this when a plan must be prepared before implementation. Next poll codex_get_workflow_status, then call codex_approve_plan when latestPlan is ready.",
    nextTools: ["codex_get_workflow_status", "codex_approve_plan"],
    mayStartTurn: true,
    idempotency: "recommended",
  },
  codex_start_review_workflow: {
    role: "workflow",
    description: "Start a durable Codex review workflow and return workflowId immediately. Use this for code review tasks. Next poll codex_get_workflow_status for progress and final report.",
    nextTools: ["codex_get_workflow_status"],
    mayStartTurn: true,
    idempotency: "recommended",
  },
  codex_get_workflow_status: {
    role: "poll_status",
    description: "Poll workflow state from storage by default. Use this for Plan Mode, execution, and review workflows. Follow nextRecommendedAction and do not create replacement work unless guidance tells you to.",
    nextTools: ["codex_approve_plan", "codex_collect_diagnostics", "codex_repair_issue"],
    passiveRead: true,
  },
  codex_adopt_workflow_plan: {
    role: "workflow",
    description: "Adopt a valid newer Plan Mode candidate already present in the workflow thread. Use this only when status or diagnostics reports an adoptable plan. Next poll codex_get_workflow_status.",
    nextTools: ["codex_get_workflow_status", "codex_approve_plan"],
    idempotency: "recommended",
  },
  codex_approve_plan: {
    role: "workflow",
    description: "Approve the latest ready plan and queue execution. Use this after codex_get_workflow_status reports plan_ready and a valid latestPlan. Next poll codex_get_workflow_status with the same workflowId.",
    nextTools: ["codex_get_workflow_status"],
    mayStartTurn: true,
    idempotency: "recommended",
  },
  codex_preflight_project_run: {
    role: "read_only",
    description: "Check whether a project is safe to use before a Codex run. Use this after project discovery and before write operations. Do not treat skipped worker-managed account checks as hard auth failures.",
    nextTools: ["codex_submit_task", "codex_start_plan_workflow", "codex_collect_diagnostics"],
    passiveRead: true,
  },
  codex_get_turn_status: {
    role: "poll_status",
    description: "Read one tracked Codex turn, including safe progress and terminal evidence. Use this when you have threadId and turnId. Do not infer stalled state from row age alone.",
    nextTools: ["codex_collect_diagnostics", "codex_interrupt_turn"],
    passiveRead: true,
  },
  codex_execute_plan: {
    role: "compatibility",
    description: "Compatibility write for executing an approved plan. Prefer codex_approve_plan or codex_submit_task with operation_type='execute_plan'. In client mode this delegates to durable workflow execution.",
    nextTools: ["codex_approve_plan", "codex_get_workflow_status", "codex_submit_task"],
    avoidWhen: ["Use codex_approve_plan for managed Plan Mode workflows."],
    mayStartTurn: true,
    idempotency: "recommended",
  },
  codex_submit_task: {
    role: "primary_write",
    description: "Queue a durable Codex write operation and return operationId immediately. For project-scoped work, pass project_id from codex_list_projects.projectId; project name or project path are accepted aliases and MCP stores the canonical projectId. Always pass client_request_id and poll codex_get_operation_status.",
    nextTools: ["codex_get_operation_status", "codex_list_pending_interactions", "codex_collect_diagnostics"],
    mayStartTurn: true,
    idempotency: "required",
  },
  codex_get_operation_status: {
    role: "poll_status",
    description: "Poll a durable operation from storage. Use this after codex_submit_task and follow nextRecommendedAction, pollRecommended, queueState, and agentGuidance. Never create a new retry while an existing operation is active.",
    nextTools: ["codex_list_pending_interactions", "codex_collect_diagnostics", "codex_repair_issue"],
    passiveRead: true,
  },
  codex_list_pending_interactions: {
    role: "read_only",
    description: "List pending approvals, input requests, or elicitation requests. Use this when operation or workflow status reports pending interaction. Next answer with codex_answer_pending_interaction or ask a human.",
    nextTools: ["codex_answer_pending_interaction", "codex_get_operation_status", "codex_get_workflow_status"],
    passiveRead: true,
  },
  codex_answer_pending_interaction: {
    role: "lifecycle",
    description: "Answer one pending Codex interaction so a turn can continue. Use this only for a listed interaction id. Next poll the owning operation, turn, or workflow.",
    nextTools: ["codex_get_operation_status", "codex_get_workflow_status", "codex_get_turn_status"],
    idempotency: "recommended",
  },
  codex_interrupt_turn: {
    role: "lifecycle",
    description: "Interrupt a running Codex turn by direct ids or durable operation/workflow context. Use this for explicit cancellation or stop conditions. Next poll status until terminal evidence is visible.",
    nextTools: ["codex_get_operation_status", "codex_get_turn_status", "codex_collect_diagnostics"],
    idempotency: "recommended",
  },
  codex_archive_thread: {
    role: "lifecycle",
    description: "Archive a known Codex thread through the worker or app-server command lane. Use this only when the thread has no active work. Next poll codex_get_worker_command_status when commandId is returned.",
    nextTools: ["codex_get_worker_command_status", "codex_get_chat_status"],
    idempotency: "recommended",
  },
  codex_unarchive_thread: {
    role: "lifecycle",
    description: "Unarchive a known Codex thread through the worker or app-server command lane. Use this only for an existing archived thread. Next poll codex_get_worker_command_status when commandId is returned.",
    nextTools: ["codex_get_worker_command_status", "codex_get_chat_status"],
    idempotency: "recommended",
  },
  codex_start_thread_compaction: {
    role: "lifecycle",
    description: "Start context compaction for a known thread and return actionId. Use this after active work is terminal. Next poll codex_get_thread_compaction_status.",
    nextTools: ["codex_get_thread_compaction_status"],
    idempotency: "recommended",
  },
  codex_get_thread_compaction_status: {
    role: "poll_status",
    description: "Poll a thread compaction action. Use this with actionId from codex_start_thread_compaction. It is passive and should return a bounded status or guidance.",
    nextTools: ["codex_collect_diagnostics", "codex_analyze_issue"],
    passiveRead: true,
  },
  codex_get_worker_status: {
    role: "poll_status",
    description: "Read central worker heartbeat and execution-mode state without starting app-server. Use this when health or queue guidance says inspect_worker_health. Next compare with queue and concurrency status.",
    nextTools: ["codex_get_queue_status", "codex_get_concurrency_status", "codex_get_app_server_status"],
    passiveRead: true,
  },
  codex_get_queue_status: {
    role: "poll_status",
    description: "Read durable queue state, queued reasons, running operations, and worker assignment. Use this to understand slot pressure or lock waits. Do not retry when queued work already exists.",
    nextTools: ["codex_get_concurrency_status", "codex_get_operation_status", "codex_collect_diagnostics"],
    passiveRead: true,
  },
  codex_get_concurrency_status: {
    role: "poll_status",
    description: "Read active turn counts and scheduler resource locks. Use this with queue status when diagnosing parallel work. Active locks are not a retry instruction by themselves.",
    nextTools: ["codex_get_queue_status", "codex_get_worker_status", "codex_collect_diagnostics"],
    passiveRead: true,
  },
  codex_get_worker_command_status: {
    role: "poll_status",
    description: "Poll a worker command created by a client-mode control action. Use this for archive, unarchive, compaction, restart, runtime refresh, and delegated lifecycle commands. Keep include_result=false unless the result is needed.",
    nextTools: ["codex_get_operation_status", "codex_get_thread_compaction_status", "codex_collect_diagnostics"],
    passiveRead: true,
  },
  codex_restart_app_server: {
    role: "lifecycle",
    description: "Restart only the MCP-owned codex-app-server subprocess. Use this only when guidance recommends restart and active work is absent or explicitly handled. In client mode this delegates to the worker command lane.",
    nextTools: ["codex_get_worker_command_status", "codex_get_app_server_status", "codex_health_summary"],
    avoidWhen: ["Do not restart blindly while active turns, pending requests, or pending interactions exist."],
    idempotency: "recommended",
  },
  codex_get_app_server_status: {
    role: "poll_status",
    description: "Read MCP-owned app-server status without starting it. Use this with worker, queue, and concurrency status to verify active work. In client mode prefer worker-derived active turns over local guesses.",
    nextTools: ["codex_get_worker_status", "codex_get_queue_status", "codex_get_concurrency_status"],
    passiveRead: true,
  },
  codex_get_runtime_capabilities: {
    role: "read_only",
    description: "Read compact runtime capabilities, models, permissions, hooks, account state, and supported methods. Use this after health or before new work. In client mode refresh queues a worker command.",
    nextTools: ["codex_get_worker_command_status", "codex_preflight_project_run"],
    passiveRead: true,
  },
  codex_health_summary: {
    role: "read_only",
    description: "Read compact MCP readiness and contract metadata. Use this first on startup, reconnect, and after MCP restart. Next inspect runtime capabilities or follow agentGuidance if health is degraded.",
    nextTools: ["codex_get_runtime_capabilities", "codex_preflight_project_run", "codex_collect_diagnostics"],
    passiveRead: true,
  },
  codex_get_agent_contract: {
    role: "read_only",
    description: "Read the machine-readable agent guide for this MCP server. Use this when tools/list metadata was unavailable or when a client wants the full contract examples. It is passive and the next normal startup call is codex_health_summary.",
    nextTools: ["codex_health_summary", "codex_get_runtime_capabilities", "codex_preflight_project_run"],
    passiveRead: true,
  },
  codex_collect_diagnostics: {
    role: "diagnostics",
    description: "Collect a scoped diagnostic snapshot with compact evidence and guidance. Use this before repair when status reports failed, stale, orphaned, or degraded state. It does not execute repairs.",
    nextTools: ["codex_analyze_issue", "codex_repair_issue"],
    passiveRead: true,
  },
  codex_get_diagnostic_logs: {
    role: "diagnostics",
    description: "Read redacted diagnostic log and app-server audit entries with filters. Use this only for targeted troubleshooting, not normal polling. Raw payload mode is for local audit and remains secret-redacted.",
    nextTools: ["codex_analyze_issue", "codex_collect_diagnostics"],
    passiveRead: true,
  },
  codex_analyze_issue: {
    role: "diagnostics",
    description: "Analyze scoped diagnostics and recommend safe next actions. Use this after collect_diagnostics or when a human needs a compact root-cause summary. Follow agentGuidance rather than inventing retries.",
    nextTools: ["codex_collect_diagnostics", "codex_repair_issue"],
    passiveRead: true,
  },
  codex_repair_issue: {
    role: "diagnostics",
    description: "Run an allowlisted repair action with dry-run first by default. Use this only when diagnostics or agentGuidance recommends a specific action. Stop when loopGuard.allowed is false.",
    nextTools: ["codex_get_operation_status", "codex_get_workflow_status", "codex_collect_diagnostics"],
    idempotency: "recommended",
  },
} satisfies Record<string, ToolContract>;

export type ToolName = keyof typeof TOOL_CONTRACT;

export function tool_metadata(name: ToolName) {
  const meta: ToolContract = TOOL_CONTRACT[name];
  return {
    description: meta.description,
    role: meta.role,
    preferred: meta.role !== "compatibility",
    nextTools: [...meta.nextTools],
    avoidWhen: [...(meta.avoidWhen ?? [])],
    idempotency: meta.idempotency ?? "not_applicable",
    passiveRead: meta.passiveRead ?? ["read_only", "poll_status", "diagnostics"].includes(meta.role),
    mayStartTurn: meta.mayStartTurn ?? false,
  };
}

const TOOL_GROUPS = [
  {
    id: "readiness",
    purpose: "Check server compatibility, runtime readiness, and project safety before new work.",
    preferredTools: [
      "codex_get_agent_contract",
      "codex_health_summary",
      "codex_get_runtime_capabilities",
      "codex_preflight_project_run",
    ],
  },
  {
    id: "durable_operations",
    purpose: "Submit long-running Codex work and poll it without holding one MCP call open.",
    preferredTools: ["codex_submit_task", "codex_get_operation_status"],
  },
  {
    id: "workflows",
    purpose: "Run Plan Mode and review workflows as durable state machines.",
    preferredTools: ["codex_start_plan_workflow", "codex_start_review_workflow", "codex_get_workflow_status", "codex_approve_plan"],
  },
  {
    id: "worker_scheduler",
    purpose: "Inspect central worker health, queue state, concurrency limits, app-server state, and worker commands.",
    preferredTools: [
      "codex_get_worker_status",
      "codex_get_queue_status",
      "codex_get_concurrency_status",
      "codex_get_worker_command_status",
    ],
  },
  {
    id: "read_history",
    purpose: "Discover projects, chats, active turns, and bounded history without starting live work.",
    preferredTools: [
      "codex_list_projects",
      "codex_list_project_chats",
      "codex_search_chats",
      "codex_get_chat_status",
      "codex_get_chat",
      "codex_get_turn_status",
    ],
  },
  {
    id: "active_turn_control",
    purpose: "Handle pending interactions, steer active turns, and interrupt test or user-requested turns.",
    preferredTools: [
      "codex_list_pending_interactions",
      "codex_answer_pending_interaction",
      "codex_submit_task",
      "codex_interrupt_turn",
    ],
  },
  {
    id: "lifecycle",
    purpose: "Archive, unarchive, compact, and poll thread lifecycle actions.",
    preferredTools: [
      "codex_archive_thread",
      "codex_unarchive_thread",
      "codex_start_thread_compaction",
      "codex_get_thread_compaction_status",
    ],
  },
  {
    id: "diagnostics_repair",
    purpose: "Collect scoped diagnostics, analyze likely cause, and run guarded repair actions.",
    preferredTools: ["codex_collect_diagnostics", "codex_analyze_issue", "codex_repair_issue"],
  },
  {
    id: "compatibility",
    purpose: "Compatibility write tools kept for older clients. New agents should use durable operations and workflows instead.",
    preferredTools: ["codex_start_chat", "codex_send_message", "codex_execute_plan"],
  },
];

const CAPABILITY_MAP = {
  selfDescription: {
    contractTool: "codex_get_agent_contract",
    startupTool: "codex_health_summary",
    primaryWriteTool: "codex_submit_task",
  },
  durableOperations: {
    primaryTool: "codex_submit_task",
    statusTool: "codex_get_operation_status",
    operationTypes: ["start_chat", "send_message", "execute_plan", "steer_turn", "fork_thread"],
  },
  planWorkflow: {
    startTool: "codex_start_plan_workflow",
    statusTool: "codex_get_workflow_status",
    approveTool: "codex_approve_plan",
  },
  reviewWorkflow: { startTool: "codex_start_review_workflow", statusTool: "codex_get_workflow_status" },
  workerScheduler: {
    workerStatusTool: "codex_get_worker_status",
    queueStatusTool: "codex_get_queue_status",
    concurrencyStatusTool: "codex_get_concurrency_status",
    commandStatusTool: "codex_get_worker_command_status",
  },
  diagnostics: {
    collectTool: "codex_collect_diagnostics",
    analyzeTool: "codex_analyze_issue",
    repairTool: "codex_repair_issue",
    rawAuditTool: "codex_get_diagnostic_logs",
  },
};

const USAGE_FLOWS = [
  {
    id: "startup",
    goal: "Verify compatibility and readiness before submitting work.",
    steps: ["codex_health_summary", "codex_get_runtime_capabilities", "codex_list_projects", "codex_preflight_project_run"],
  },
  {
    id: "new_task",
    goal: "Start durable work without holding a long MCP call open.",
    steps: ["codex_submit_task", "codex_get_operation_status", "codex_list_pending_interactions"],
  },
  {
    id: "long_running_poll",
    goal: "Track active work and avoid duplicate retries.",
    steps: [
      "codex_get_operation_status",
      "codex_get_queue_status",
      "codex_get_concurrency_status",
      "codex_collect_diagnostics",
    ],
  },
  {
    id: "plan_mode",
    goal: "Prepare a plan, approve it, and follow execution.",
    steps: ["codex_start_plan_workflow", "codex_get_workflow_status", "codex_approve_plan", "codex_get_workflow_status"],
  },
  {
    id: "review",
    goal: "Run a Codex review and poll report state.",
    steps: ["codex_start_review_workflow", "codex_get_workflow_status"],
  },
  {
    id: "steer",
    goal: "Add context to an active turn without creating a new turn.",
    steps: ["codex_get_operation_status", "codex_submit_task", "codex_get_operation_status"],
  },
  {
    id: "interrupt",
    goal: "Stop an active turn intentionally.",
    steps: ["codex_interrupt_turn", "codex_get_operation_status", "codex_collect_diagnostics"],
  },
  {
    id: "lifecycle",
    goal: "Run thread archive, unarchive, or compaction through pollable commands.",
    steps: [
      "codex_archive_thread",
      "codex_get_worker_command_status",
      "codex_start_thread_compaction",
      "codex_get_thread_compaction_status",
    ],
  },
  {
    id: "diagnostics_recovery",
    goal: "Recover only through scoped diagnostics and guarded repair.",
    steps: ["codex_collect_diagnostics", "codex_analyze_issue", "codex_repair_issue"],
  },
];

const GLOBAL_RULES = [
  "Call codex_health_summary on startup, reconnect, and after MCP restart.",
  "Use codex_submit_task for long-running writes and poll codex_get_operation_status.",
  "Always pass a stable client_request_id for retry-safe write requests.",
  "After CODEX_TIMEOUT or CODEX_STATE_BUSY, retry the same client_request_id instead of minting a new request.",
  "Do not create a replacement operation while an existing operation is active, queued, or recoverable.",
  "Follow agentGuidance.instructions before marking work blocked.",
  "Run risky repair actions with dry_run=true first.",
  "Stop automatic recovery when loopGuard.allowed is false.",
  "In client mode, write and lifecycle actions are delegated to the central worker.",
  "Project arguments accept the canonical projectId, the listed project name, or the project path; MCP canonicalizes them before durable writes.",
];

const RUNTIME_LIMITS = {
  readSurface: "Status and read tools are passive and bounded by default.",
  redaction: "Public responses are agent_safe by default: no raw prompts, raw private paths, tokens, account ids, or exact token counts.",
  planModeSandboxFloor: "Plan Mode never sends read-only to app-server; MCP raises it to workspace-write or a configured stronger policy.",
  workerSlots: {
    globalDefault: 4,
    perProjectDefault: 3,
    perAgentDefault: 3,
    perThreadDefault: 1,
    writeWithoutResourceKeys: "workspace-write and danger-full-access turns take a broad project write lock unless resource_keys are provided.",
  },
  terminalEvidence: "Operations become terminal only from trusted app-server, hook Stop, or transcript terminal evidence.",
};

const FULL_EXAMPLES = {
  durableStartChat: {
    tool: "codex_submit_task",
    arguments: {
      operation_type: "start_chat",
      project_id: "<projectId|projectName|projectPath>",
      message: "MCP task text",
      client_request_id: "<stable id>",
      agent_id: "<agent id>",
      resource_keys: ["project:area"],
    },
    next: { tool: "codex_get_operation_status", arguments: { operation_id: "<operationId>" } },
  },
  planWorkflow: {
    start: {
      tool: "codex_start_plan_workflow",
      arguments: { project_id: "<projectId|projectName|projectPath>", message: "Prepare a plan" },
    },
    poll: { tool: "codex_get_workflow_status", arguments: { workflow_id: "<workflowId>" } },
    approve: { tool: "codex_approve_plan", arguments: { workflow_id: "<workflowId>", client_request_id: "<stable id>" } },
  },
  safeRecovery: {
    diagnostics: { tool: "codex_collect_diagnostics", arguments: { operation_id: "<operationId>" } },
    repairDryRun: {
      tool: "codex_repair_issue",
      arguments: { operation_id: "<operationId>", action: "<recommended action>", dry_run: true },
    },
  },
};

interface GuideOptions {
  contract_version: string;
  tool_surface_hash: string;
  detail?: string;
  client_type?: string | null;
  include_examples?: boolean;
}

export function tool_groups() {
  return structuredClone(TOOL_GROUPS);
}

export function guide_hash(guide: Payload): string {
  const payload = { ...guide };
  delete payload.guideHash;
  return sha256(canonical_json(payload));
}

export function build_agent_contract(options: GuideOptions) {
  const detail = options.detail === "full" ? "full" : "compact";
  const guide = {
    version: GUIDE_VERSION,
    contractVersion: options.contract_version,
    toolSurfaceHash: options.tool_surface_hash,
    clientType: options.client_type || "generic-agent",
    recommendedStartupTool: "codex_health_summary",
    recommendedPrimaryWriteTool: "codex_submit_task",
    recommendedStartupFlow: "startup",
    capabilityMap: structuredClone(CAPABILITY_MAP),
    usageFlows: structuredClone(USAGE_FLOWS),
    globalRules: [...GLOBAL_RULES],
    runtimeLimits: structuredClone(RUNTIME_LIMITS),
    toolGroups: tool_groups(),
    detail,
    ...(detail === "full" || options.include_examples ? { examples: structuredClone(FULL_EXAMPLES) } : {}),
  };
  return { ...guide, guideHash: guide_hash(guide) };
}

export function compact_tools_list_contract(options: Pick<GuideOptions, "contract_version" | "tool_surface_hash">) {
  const guide = build_agent_contract(options);
  return {
    codexMcpGuide: guide,
    recommendedStartupTool: guide.recommendedStartupTool,
    recommendedPrimaryWriteTool: guide.recommendedPrimaryWriteTool,
    toolGroups: guide.toolGroups,
  };
}
