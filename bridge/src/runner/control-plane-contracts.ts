import { z } from "zod";
import { findSecretValues } from "../policies/secret-patterns.js";

export const ControlPlaneRunnerSchema = z.enum(["codex_app_server", "pi_rpc"]);
export type ControlPlaneRunner = z.infer<typeof ControlPlaneRunnerSchema>;

export const REQUIRED_CONTROL_PLANE_TOOLS = [
  "codex_health_summary",
  "codex_preflight_project_run",
  "codex_submit_task",
  "codex_get_operation_status",
  "codex_list_pending_interactions",
  "codex_answer_pending_interaction",
  "codex_interrupt_turn"
] as const;

// Admission is required only for new submissions, never to observe a bound turn.
export type ControlPlaneToolName = typeof REQUIRED_CONTROL_PLANE_TOOLS[number] | "codex_get_worker_command_status" | "codex_get_worker_status";

export const WorkerUnavailableReasonSchema = z.enum([
  "no_live_worker", "stale_heartbeat", "config_fingerprint_mismatch", "runner_unavailable", "worker_unavailable"
]);

export const ControlPlaneWorkerStatusSchema = z.object({
  ok: z.literal(true),
  admission: z.discriminatedUnion("ready", [
    z.object({ ready: z.literal(true), reason: z.literal("compatible_worker_available") }),
    z.object({ ready: z.literal(false), reason: WorkerUnavailableReasonSchema })
  ])
});

const BoundedIdSchema = z.string()
  .min(1)
  .max(1_024)
  .refine((value) => !/[\0\r\n]/.test(value), "Control-plane ids must not contain control characters.");
const NullableIdSchema = BoundedIdSchema.nullable();
const TurnIdentity = z.object({
  turnId: NullableIdSchema.optional(),
  turn_id: NullableIdSchema.optional()
});

function checkTurnIdentity({ turnId, turn_id }: z.infer<typeof TurnIdentity>, context: z.RefinementCtx) {
  if (turnId === undefined && turn_id === undefined) {
    context.addIssue({ code: "custom", path: ["turnId"], message: "A turn identity is required." });
  } else if (turnId != null && turn_id != null && turnId !== turn_id) {
    context.addIssue({ code: "custom", path: ["turnId"], message: "turnId and turn_id must identify the same turn." });
  }
}

const BoundedTextSchema = z.string().max(20_000);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i);

const HealthVersionSchema = z.object({
  serverName: z.literal("codex-control-plane-mcp"),
  serverVersion: z.string().min(1).max(100),
  contractVersion: z.literal("1"),
  toolSurfaceHash: Sha256Schema,
  guideVersion: z.string().min(1).max(100),
  guideHash: Sha256Schema,
  stableTools: z.array(z.string().min(1).max(200)).max(200)
}).passthrough().superRefine((value, context) => {
  for (const tool of REQUIRED_CONTROL_PLANE_TOOLS) {
    if (!value.stableTools.includes(tool)) {
      context.addIssue({ code: "custom", path: ["stableTools"], message: `Required tool is missing: ${tool}` });
    }
  }
});

export const ControlPlaneHealthResponseSchema = z.object({
  ok: z.literal(true),
  overallStatus: z.enum(["healthy", "degraded", "broken"]),
  version: HealthVersionSchema,
  nextRecommendedAction: z.string().min(1).max(200),
  pollRecommended: z.boolean()
}).passthrough().transform((value) => ({
  serverName: value.version.serverName,
  serverVersion: value.version.serverVersion,
  contractVersion: value.version.contractVersion,
  toolSurfaceHash: value.version.toolSurfaceHash,
  guideVersion: value.version.guideVersion,
  guideHash: value.version.guideHash,
  stableTools: value.version.stableTools,
  overallStatus: value.overallStatus,
  nextRecommendedAction: value.nextRecommendedAction,
  pollRecommended: value.pollRecommended
}));

const Sandbox = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const Approval = z.enum(["never", "on-request", "on-failure", "untrusted"]);
const RuntimePolicyRequest = z.object({
  requestedSandbox: Sandbox.or(z.literal("respect_existing")).nullable(),
  requestedApprovalPolicy: Approval.or(z.enum(["respect_existing", "never_auto_approve"])).nullable(),
  effectiveSandbox: Sandbox.nullable(),
  effectiveApprovalPolicy: Approval.nullable(),
  runtimePolicyAdjusted: z.boolean()
});
// Null effective means native defaults; null applied means no confirmation.
// Never turn a requested value or an echoed config object into a receipt.
const RuntimePolicy = RuntimePolicyRequest.extend({
  mode: z.enum(["default", "plan"]),
  source: z.enum(["codex", "configured"]),
  appliedSandbox: Sandbox.nullable(),
  appliedApprovalPolicy: Approval.nullable(),
  appliedSource: z.enum(["thread/start", "thread/resume", "thread/fork"]).nullable()
}).refine(p => p.appliedSource !== null || (p.appliedSandbox === null && p.appliedApprovalPolicy === null));

// Only the old Plan-only shape lacked applied evidence. In particular, a
// partial modern receipt must not fall back to the old shape.
const LegacyPlanPolicy = RuntimePolicyRequest.extend({
  mode: z.literal("plan"),
  source: z.literal("codex").optional(),
  appliedSandbox: z.never().optional(),
  appliedApprovalPolicy: z.never().optional(),
  appliedSource: z.never().optional(),
  sandboxFloor: Sandbox.nullable(),
  sandboxPolicyAdjusted: z.boolean(),
  approvalPolicyAdjusted: z.boolean(),
  adjustmentReason: z.enum([
    "plan_mode_requires_workspace_write", "plan_mode_uses_configured_sandbox_floor",
    "plan_mode_uses_configured_runtime_policy", "plan_mode_uses_configured_approval_policy"
  ]).nullable()
}).refine(p => p.source !== "codex" || (
  p.requestedSandbox === null && p.requestedApprovalPolicy === null && p.effectiveSandbox === null
  && p.effectiveApprovalPolicy === null && p.sandboxFloor === null && !p.runtimePolicyAdjusted
)).transform((p): z.infer<typeof RuntimePolicy> => ({
  ...RuntimePolicyRequest.parse(p),
  mode: p.mode,
  source: p.source ?? "configured",
  appliedSandbox: null,
  appliedApprovalPolicy: null,
  appliedSource: null
}));
const WireRuntimePolicy = z.union([RuntimePolicy, LegacyPlanPolicy]);

const PreflightCheckSchema = z.object({
  name: z.string().min(1).max(200),
  status: z.enum(["ok", "warning", "error", "skipped"]),
  message: BoundedTextSchema
}).passthrough();

export const ControlPlanePreflightResponseSchema = z.object({
  ok: z.boolean(),
  status: z.enum(["ok", "warning", "error", "ready", "degraded", "failed"]),
  cwd: z.string().min(1).max(32_768),
  projectId: BoundedIdSchema,
  runtimePolicy: WireRuntimePolicy.optional(),
  checks: z.array(PreflightCheckSchema).max(100),
  nextRecommendedAction: z.string().min(1).max(200),
  pollRecommended: z.boolean()
}).passthrough().transform((value) => ({
  ok: value.ok,
  status: value.status,
  cwd: value.cwd,
  projectId: value.projectId,
  ...(value.runtimePolicy ? { runtimePolicy: value.runtimePolicy } : {}),
  checks: value.checks.map(({ name, status, message }) => ({ name, status, message })),
  nextRecommendedAction: value.nextRecommendedAction,
  pollRecommended: value.pollRecommended
}));

export const ControlPlaneOperationStatusValueSchema = z.enum([
  "queued",
  "starting_app_server",
  "starting_thread",
  "starting_review",
  "starting_turn",
  "accepted",
  "started",
  "running",
  "first_message_received",
  "waiting_for_approval",
  "waiting_for_user_input",
  "completed",
  "failed",
  "aborted",
  "cancelled",
  "canceled",
  "interrupted",
  "timed_out",
  "unknown",
  "orphaned",
  "unknown_after_app_server_exit"
]);

export const TERMINAL_OPERATION_STATUSES = new Set<z.infer<typeof ControlPlaneOperationStatusValueSchema>>([
  "completed",
  "failed",
  "aborted",
  "cancelled",
  "canceled",
  "interrupted",
  "timed_out",
  "unknown",
  "orphaned",
  "unknown_after_app_server_exit"
]);

// A confirmed interruption can be the result of an operator request or
// exhaustion of this run's time budget. Neither request alone is a terminal.
export function planeTerminalOutcome(
  status: z.infer<typeof ControlPlaneOperationStatusValueSchema>,
  trusted: boolean | undefined,
  interruption: "interrupted" | "timed_out" = "interrupted"
): "completed" | "failed" | "interrupted" | "timed_out" | "unknown" {
  if (trusted !== true) return "unknown";
  switch (status) {
    case "completed":
    case "timed_out":
      return status;
    case "failed":
    case "aborted":
      return "failed";
    case "canceled":
    case "cancelled":
    case "interrupted":
      return interruption;
    default:
      return "unknown";
  }
}

// Plane status-v2 reports UTC timestamps with microsecond precision and an
// explicit offset. Project the named observations only, never an arbitrary
// turn payload (which can include prompts, commands and private identities).
const ObservationTime = z.string().max(64).datetime({ offset: true }).nullish();
const ObservationCode = z.string().max(200).regex(/^[a-zA-Z][a-zA-Z0-9_./-]*$/)
  .refine((value) => findSecretValues(value).length === 0).nullish();
const TimestampCorrection = { timestampCorrected: z.boolean().optional() };
const WorkerIssue = z.object({
  effectiveStatus: z.enum(["degraded", "stale", "exited", "stopped"]),
  lastHeartbeatAt: ObservationTime,
  ...TimestampCorrection
});

// Queue capacity, submitter/worker compatibility and query/operation mismatch
// are independent signals. Keep the codes, not worker identities or fingerprints.
const QueueDiagnosticsSchema = z.object({
  queueStatus: z.enum([...ControlPlaneOperationStatusValueSchema.options, "legacy_inline", "scheduled"]),
  queuedReason: z.enum([
    ...WorkerUnavailableReasonSchema.options, "waiting_for_worker", "global_slot_limit", "project_slot_limit",
    "agent_slot_limit", "thread_slot_limit", "write_project_slot_limit", "resource_lock_conflict",
    "app_server_backpressure", "idempotent_existing_operation", "retry_after_worker_error"
  ]).nullable().optional(),
  workerCompatibility: z.object({
    compatibleWorkerAvailable: z.boolean(),
    reason: z.enum([...WorkerUnavailableReasonSchema.options, "compatible_worker_available", "unknown_submitter_config"])
  }).refine(value => value.compatibleWorkerAvailable === (value.reason === "compatible_worker_available")).optional()
});

export const ControlPlaneObservationSchema = z.object({
  runtimePolicy: RuntimePolicy.optional(),
  timing: z.object({
    createdAt: ObservationTime,
    dispatchedAt: ObservationTime,
    completedAt: ObservationTime,
    turnStartedAt: ObservationTime,
    turnCompletedAt: ObservationTime,
    ...TimestampCorrection
  }).optional(),
  workerState: WorkerIssue.optional(),
  queueState: QueueDiagnosticsSchema.optional(),
  configRecoveryState: z.object({ state: z.literal("mismatch") }).optional(),
  executionObservation: z.object({
    state: z.enum(["not_started", "current", "unknown", "terminal"]),
    recordedStatus: ControlPlaneOperationStatusValueSchema.optional(),
    currentStatus: ControlPlaneOperationStatusValueSchema.nullish(),
    lastObservedAt: ObservationTime,
    lastProgressAt: ObservationTime,
    method: ObservationCode,
    stage: ObservationCode,
    process: z.object({
      state: z.enum(["running", "unknown", "exited"]),
      exitCode: z.number().int().nullish(),
      signal: ObservationCode,
      exitedAt: ObservationTime,
      ...TimestampCorrection
    }).optional(),
    connection: z.enum(["connected", "disconnected", "unresponsive", "unknown"]).optional(),
    reason: ObservationCode,
    reasonAt: ObservationTime,
    ...TimestampCorrection
  }).nullish(),
  reconciliationState: z.object({
    trustedTerminal: z.boolean(),
    terminalEvidenceSource: ObservationCode,
    preTurnRejection: z.discriminatedUnion("code", [
      z.object({ code: z.literal("CODEX_PERMISSION_DENIED"), field: z.enum(["sandbox", "approval_policy"]).optional() }),
      z.object({ code: z.literal("CODEX_SEND_FAILED"), method: z.enum(["thread/start", "thread/resume", "thread/fork"]) })
    ]).optional(),
    terminalEvidenceRecovered: z.boolean().optional(),
    terminalEventAt: ObservationTime,
    statusCorrected: z.boolean().optional(),
    ...TimestampCorrection
  }).nullish(),
  interruptState: z.object({
    requestedAt: ObservationTime,
    acknowledgedAt: ObservationTime,
    confirmedAt: ObservationTime,
    rejectedAt: ObservationTime,
    unconfirmedAt: ObservationTime,
    ...TimestampCorrection
  }).nullish()
});

type ControlPlaneObservation = z.infer<typeof ControlPlaneObservationSchema>;

// Plane sends labels, not command lines. Unknown invocations have a null label;
// an arbitrary string is not a safe display value or a test receipt.
const CommandLabel = z.string().max(64).regex(
  /^(?:git (?:status|diff|log|show|add|commit|restore|switch|branch|fetch|pull|push)|(?:corepack )?(?:pnpm|npm|yarn|bun)(?: run)? (?:build|lint|typecheck|install)|(?:cargo|go|dotnet) build|tsc|eslint|rg|grep|cat|ls|find|sed|apply_patch)$/
);
const TestLabel = z.string().max(64).regex(
  /^(?:(?:corepack )?(?:pnpm|npm|yarn|bun)(?: run)? test|(?:uv run |python3? -m )?pytest|(?:npx |pnpm exec )?(?:vitest(?: run)?|jest)|(?:cargo|go|dotnet) test|node --test)$/
);
export const ControlPlaneExecutionEvidenceSchema = z.object({
  truncated: z.boolean(),
  earlierTests: z.enum(["not_observed", "passed", "failed", "unknown"]).optional(),
  actions: z.array(z.object({
    kind: z.enum(["command", "read", "write", "search", "image", "agent", "tool"]),
    outcome: z.enum(["succeeded", "failed", "unknown"]),
    command: CommandLabel.nullish(),
    test: TestLabel.nullable(),
    exitCode: z.number().int().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    observedAt: z.string().max(64).datetime({ offset: true })
  })).max(64)
});

export const ControlPlaneSessionResultSchema = z.object({
  produced: z.boolean(),
  source: z.enum(["assistant", "plan", "artifact", "tool"]).nullable()
});

const ReceiptId = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)
  .refine(value => findSecretValues(value).length === 0);
const SteerTargetId = z.string().max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
  .refine(value => findSecretValues(value).length === 0);
const SteerTargetStateSchema = z.object({
  accepted: z.boolean(),
  targetThreadId: SteerTargetId,
  targetTurnId: SteerTargetId
});

export const CodexSteerStateSchema = SteerTargetStateSchema.extend({
  clientUserMessageId: SteerTargetId.nullish(),
  dispatchingAt: ObservationTime,
  sentAt: ObservationTime,
  acknowledgedAt: ObservationTime,
  rejectedAt: ObservationTime,
  ...TimestampCorrection
});

export const PiSteerStateSchema = SteerTargetStateSchema.extend({
  outcome: z.enum(["pending", "accepted", "not_sent", "rejected", "unknown"]),
  disposition: z.enum(["queued", "handled"]).nullable(),
  clientUserMessageId: z.null()
});

const PendingInteractionStatusSchema = z.enum([
  "pending", "receipt_pending", "answered", "auto_declined", "expired", "failed", "orphaned_after_app_server_exit"
]);
const CommandStatus = z.enum(["queued", "running", "completed", "failed", "canceled", "cancelled", "timed_out", "unknown"]);
const CommandReceipt = z.object({
  operationId: ReceiptId,
  commandId: ReceiptId,
  status: CommandStatus,
  createdAt: ObservationTime,
  completedAt: ObservationTime,
  ...TimestampCorrection,
  delivery: z.object({
    claimedAt: ObservationTime,
    dispatchingAt: ObservationTime,
    sentAt: ObservationTime,
    acknowledgedAt: ObservationTime,
    rejectedAt: ObservationTime,
    reason: z.enum([
      "rpc_rejected", "deadline_elapsed", "already_requested", "dispatch_unconfirmed", "worker_stopped",
      "command_failed", "worker_exited", "target_changed", "app_server_exited", "interaction_resolved",
      "interaction_expired", "interaction_orphaned", "turn_terminal"
    ]).optional(),
    ...TimestampCorrection
  })
});

// The command result is historical. Later terminal evidence belongs to the
// target operation and must not be inferred from an ACK, pipe write or timer.
export const ControlPlaneControlsSchema = z.object({
  commands: z.array(z.discriminatedUnion("commandType", [
    CommandReceipt.extend({
      commandType: z.literal("codex_interrupt_turn"),
      result: z.object({
        requestAccepted: z.boolean().optional(),
        interrupted: z.boolean().optional(),
        terminalConfirmed: z.boolean().optional()
      })
    }),
    CommandReceipt.extend({
      commandType: z.literal("codex_answer_pending_interaction"),
      interactionId: ReceiptId,
      interactionStatus: PendingInteractionStatusSchema,
      resolvedAt: ObservationTime,
      result: z.object({ answered: z.boolean().optional() })
    })
  ])).max(20),
  steers: z.array(z.object({
    operationId: ReceiptId,
    status: ControlPlaneOperationStatusValueSchema,
    createdAt: ObservationTime,
    claimedAt: ObservationTime,
    startedAt: ObservationTime,
    steerState: CodexSteerStateSchema,
    ...TimestampCorrection
  })).max(20),
  truncated: z.boolean()
});

const ControlPlaneOperationFieldsSchema = z.object({
  ok: z.literal(true),
  runner: ControlPlaneRunnerSchema.optional(),
  lastError: z.unknown().optional(),
  operationId: BoundedIdSchema,
  clientRequestId: BoundedIdSchema,
  operationType: z.enum(["start_chat", "send_message", "execute_plan", "steer_turn", "fork_thread"]),
  status: ControlPlaneOperationStatusValueSchema,
  phase: z.string().min(1).max(200),
  projectId: NullableIdSchema,
  cwd: z.string().min(1).max(32_768).nullish(),
  acceptedCwdSha256: Sha256Schema.optional(),
  chatId: NullableIdSchema,
  threadId: NullableIdSchema,
  ...TurnIdentity.shape,
  workflowId: NullableIdSchema,
  ...ControlPlaneObservationSchema.omit({ timing: true }).shape,
  runtimePolicy: WireRuntimePolicy.optional(),
  createdAt: ObservationTime,
  startedAt: ObservationTime,
  completedAt: ObservationTime,
  ...TimestampCorrection,
  turnStatus: z.object({
    threadId: NullableIdSchema,
    turnId: NullableIdSchema,
    startedAt: ObservationTime,
    completedAt: ObservationTime,
    ...TimestampCorrection
  }).nullish(),
  workerState: WorkerIssue.extend({
    workerId: NullableIdSchema,
    effectiveStatus: WorkerIssue.shape.effectiveStatus.or(z.literal("running")).nullish()
  }).optional(),
  queueState: QueueDiagnosticsSchema.extend({ workerId: NullableIdSchema.optional() }).optional(),
  sessionResult: ControlPlaneSessionResultSchema.nullish(),
  executionEvidence: ControlPlaneExecutionEvidenceSchema.nullish(),
  finalReport: z.object({
    text: z.string().max(100_000),
    truncated: z.boolean(),
    threadId: NullableIdSchema,
    turnId: NullableIdSchema
  }).nullish(),
  runnerState: z.object({ promptDisposition: z.string().min(1).max(100).optional() }).optional(),
  nextRecommendedAction: z.string().min(1).max(200),
  recommendedPollAfterSeconds: z.number().int().nonnegative().max(86_400),
  pollRecommended: z.boolean()
}).passthrough().superRefine(checkTurnIdentity).refine(value => {
  const state = value.reconciliationState;
  const rejected = state?.terminalEvidenceSource === "operation.pre_turn_rejection";
  if (!rejected && !state?.preTurnRejection) return true;
  // A thread refusal settles the operation, not a turn or an interruption.
  return rejected && state?.trustedTerminal && !!state.preTurnRejection && !!state.terminalEventAt
    && value.runner !== "pi_rpc" && value.status === "failed" && value.phase === "failed"
    && value.turnId == null && value.turn_id == null;
}, "Invalid pre-turn rejection receipt.");

// Plane starts the operation clock on its first dispatch, before the App
// Server starts a turn. Neither wall interval measures active model time.
function operationTiming(value: z.output<typeof ControlPlaneOperationFieldsSchema>) {
  const turn = value.turnStatus?.threadId && value.turnStatus.turnId
    && value.turnStatus.threadId === value.threadId && value.turnStatus.turnId === (value.turnId ?? value.turn_id)
    ? value.turnStatus : undefined;
  if (!value.createdAt && !value.startedAt && !value.completedAt && !turn?.startedAt && !turn?.completedAt
    && !value.timestampCorrected && !turn?.timestampCorrected) return;
  return {
    createdAt: value.createdAt ?? null,
    dispatchedAt: value.startedAt ?? null,
    completedAt: value.completedAt ?? null,
    turnStartedAt: turn?.startedAt ?? null,
    turnCompletedAt: value.reconciliationState?.trustedTerminal ? turn?.completedAt ?? null : null,
    ...(value.timestampCorrected || turn?.timestampCorrected ? { timestampCorrected: true } : {})
  };
}

const projectControlPlaneOperation = (value: z.output<typeof ControlPlaneOperationFieldsSchema>) => ({
  operationId: value.operationId,
  clientRequestId: value.clientRequestId,
  // Older Codex responses omit the backend; Pi responses must identify themselves.
  runner: value.runner ?? "codex_app_server",
  ...(value.runner === "pi_rpc" && typeof value.lastError === "string" && value.lastError
    ? { lastError: value.lastError.slice(0, 1_000) } : {}),
  operationType: value.operationType,
  status: value.status,
  phase: value.phase,
  projectId: value.projectId,
  cwd: value.cwd,
  ...(value.acceptedCwdSha256 === undefined ? {} : { acceptedCwdSha256: value.acceptedCwdSha256 }),
  chatId: value.chatId,
  threadId: value.threadId,
  turnId: value.turnId ?? value.turn_id ?? null,
  workflowId: value.workflowId,
  ...controlPlaneObservation({
    ...value, timing: operationTiming(value),
    // A worker heartbeat is not turn liveness. Only report an observed issue
    // with the worker assigned to this operation, never an identity.
    workerState: value.workerState?.workerId && value.workerState.workerId === value.queueState?.workerId
      && value.workerState.effectiveStatus && value.workerState.effectiveStatus !== "running"
      && !value.reconciliationState?.trustedTerminal ? WorkerIssue.parse(value.workerState) : undefined
  }),
  ...(value.queueState === undefined ? {} : { queueState: value.queueState }),
  ...(value.sessionResult ? { sessionResult: value.sessionResult } : {}),
  ...(value.executionEvidence ? { executionEvidence: value.executionEvidence } : {}),
  // Never use a different turn's report, even when a runtime reuses the thread.
  ...(TERMINAL_OPERATION_STATUSES.has(value.status) && value.threadId && value.finalReport?.threadId === value.threadId
    && value.finalReport.turnId && value.finalReport.turnId === (value.turnId ?? value.turn_id)
    ? { finalReport: { text: value.finalReport.text, truncated: value.finalReport.truncated } } : {}),
  ...(value.runnerState === undefined ? {} : { runnerState: value.runnerState }),
  nextRecommendedAction: value.nextRecommendedAction,
  recommendedPollAfterSeconds: value.recommendedPollAfterSeconds,
  pollRecommended: value.pollRecommended
});

export function controlPlaneObservation(value: ControlPlaneObservation & { status?: string; runner?: string }): ControlPlaneObservation {
  return {
    ...(value.runner !== "pi_rpc" && value.runtimePolicy ? { runtimePolicy: value.runtimePolicy } : {}),
    ...(value.timing ? { timing: value.timing } : {}),
    ...(value.workerState ? { workerState: value.workerState } : {}),
    // Scheduling readiness is not evidence about an already running or settled turn.
    ...(value.status === "queued" && value.queueState ? { queueState: QueueDiagnosticsSchema.parse(value.queueState) } : {}),
    ...(value.configRecoveryState === undefined ? {} : { configRecoveryState: value.configRecoveryState }),
    ...(value.executionObservation === undefined ? {} : { executionObservation: value.executionObservation }),
    ...(value.reconciliationState === undefined ? {} : { reconciliationState: value.reconciliationState }),
    ...(value.interruptState === undefined ? {} : { interruptState: value.interruptState })
  };
}

export const ControlPlaneOperationResponseSchema = ControlPlaneOperationFieldsSchema.safeExtend({
  steerState: CodexSteerStateSchema.optional(),
  controls: ControlPlaneControlsSchema.optional()
}).transform((value) => ({
  ...projectControlPlaneOperation(value),
  ...(value.controls === undefined ? {} : { controls: value.controls }),
  ...(value.steerState === undefined ? {} : { steerState: value.steerState })
}));

export const ControlPlanePiSteerResponseSchema = ControlPlaneOperationFieldsSchema.safeExtend({
  steerState: PiSteerStateSchema
}).transform((value) => ({
  ...projectControlPlaneOperation(value),
  steerState: value.steerState
}));

const PendingInteractionQuestionSchema = z.object({
  id: NullableIdSchema,
  question: BoundedTextSchema.nullable(),
  isSecret: z.boolean(),
  type: z.string().min(1).max(100).optional(),
  options: z.array(z.string().max(2_000)).max(50).optional()
}).passthrough().transform(({ id, question, isSecret, type, options }) => ({
  id,
  question,
  isSecret,
  ...(type === undefined ? {} : { type }),
  ...(options === undefined ? {} : { options })
}));

const ScalarApprovalDecisionSchema = z.enum(["accept", "acceptForSession", "decline", "cancel"]);
const StructuredApprovalDecisionSchema = z.record(
  z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,99}$/),
  z.json()
).refine((value) => Object.keys(value).length === 1, "A structured approval decision must contain one decision key.")
  .refine((value) => JSON.stringify(value).length <= 20_000, "A structured approval decision is too large.");
const AvailableApprovalDecisionSchema = z.union([ScalarApprovalDecisionSchema, StructuredApprovalDecisionSchema]);

const PendingInteractionSchema = z.object({
  interactionId: BoundedIdSchema,
  operationId: BoundedIdSchema.optional(),
  operation_id: BoundedIdSchema.optional(),
  method: z.string().min(1).max(200),
  kind: z.string().min(1).max(100),
  threadId: NullableIdSchema,
  ...TurnIdentity.shape,
  status: PendingInteractionStatusSchema,
  terminal: z.boolean(),
  prompt: BoundedTextSchema.optional(),
  promptSummary: z.object({
    chars: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{16}$/),
    truncated: z.boolean()
  }).optional(),
  availableDecisions: z.array(AvailableApprovalDecisionSchema).max(50).nullable().optional(),
  questions: z.array(PendingInteractionQuestionSchema).max(50),
  response: z.unknown().optional(),
  responseRedacted: z.boolean().optional()
}).passthrough().superRefine((value, context) => {
  if (value.prompt === undefined && value.promptSummary === undefined) {
    context.addIssue({ code: "custom", path: ["prompt"], message: "Expected a prompt or prompt summary." });
  }
  if (
    value.operationId !== undefined
    && value.operation_id !== undefined
    && value.operationId !== value.operation_id
  ) {
    context.addIssue({
      code: "custom",
      path: ["operationId"],
      message: "operationId and operation_id must identify the same operation."
    });
  }
  checkTurnIdentity(value, context);
}).transform((value) => ({
  interactionId: value.interactionId,
  ...(value.operationId === undefined && value.operation_id === undefined
    ? {}
    : { operationId: value.operationId ?? value.operation_id }),
  method: value.method,
  kind: value.kind,
  threadId: value.threadId,
  turnId: value.turnId ?? value.turn_id ?? null,
  status: value.status,
  terminal: value.terminal,
  // Status v2 omits the raw prompt. Only the validated questions are projected.
  prompt: value.prompt ?? "",
  availableDecisions: value.availableDecisions ?? [],
  questions: value.questions,
  ...(value.response === undefined ? {} : { response: value.response }),
  ...(value.responseRedacted === undefined ? {} : { responseRedacted: value.responseRedacted })
}));

export const ControlPlanePendingInteractionsResponseSchema = z.object({
  ok: z.literal(true),
  operationId: NullableIdSchema,
  workflowId: NullableIdSchema,
  threadId: NullableIdSchema,
  ...TurnIdentity.shape,
  interactions: z.array(PendingInteractionSchema).max(200),
  returned_count: z.number().int().nonnegative().max(200).optional(),
  returnedCount: z.number().int().nonnegative().max(200)
}).passthrough().superRefine((value, context) => {
  checkTurnIdentity(value, context);
  if (
    value.returned_count !== undefined
    && value.returned_count !== value.returnedCount
  ) {
    context.addIssue({
      code: "custom",
      path: ["returnedCount"],
      message: "returnedCount and returned_count must identify the same response."
    });
  }
}).transform((value) => ({
  operationId: value.operationId,
  workflowId: value.workflowId,
  threadId: value.threadId,
  turnId: value.turnId ?? value.turn_id ?? null,
  interactions: value.interactions,
  returnedCount: value.returnedCount
}));

/**
 * Only a direct answer or a settled worker result can supply this evidence.
 * A queued command receipt by itself never acknowledges the answer.
 */
export const ControlPlaneAnswerAcknowledgementSchema = z.object({
  ok: z.literal(true),
  answered: z.literal(true),
  interaction: PendingInteractionSchema,
  response: z.unknown().optional(),
  responseRedacted: z.boolean()
}).passthrough();

export const ControlPlaneInteractionAnswerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("approval"),
    interactionId: BoundedIdSchema,
    decision: ScalarApprovalDecisionSchema.optional(),
    decisionPayload: StructuredApprovalDecisionSchema.optional()
  }).strict().superRefine((value, context) => {
    if ((value.decision === undefined) === (value.decisionPayload === undefined)) {
      context.addIssue({ code: "custom", message: "Provide exactly one approval decision." });
    }
  }),
  z.object({
    kind: z.literal("user_input"),
    interactionId: BoundedIdSchema,
    answers: z.record(BoundedIdSchema, z.union([z.string().max(2_000), z.array(z.string().max(2_000)).max(20)]))
  }).strict(),
  z.object({
    kind: z.literal("elicitation"),
    interactionId: BoundedIdSchema,
    action: z.enum(["accept", "decline", "cancel"]),
    content: z.record(z.string().max(200), z.unknown()).optional()
  }).strict(),
  z.object({
    kind: z.literal("permissions"),
    interactionId: BoundedIdSchema,
    permissions: z.record(z.string().max(200), z.unknown()),
    scope: z.enum(["turn", "session"]).default("turn")
  }).strict()
]);

export const ControlPlaneCommandAckSchema = z.object({
  ok: z.literal(true),
  commandId: BoundedIdSchema,
  commandType: z.enum(["codex_answer_pending_interaction", "codex_interrupt_turn"]),
  status: z.enum(["queued", "running", "completed", "failed"]),
  executionMode: z.literal("client"),
  nextRecommendedAction: z.string().min(1).max(200),
  recommendedPollAfterSeconds: z.number().int().nonnegative().max(86_400),
  pollRecommended: z.boolean()
}).passthrough().transform((value) => ({
  commandId: value.commandId,
  commandType: value.commandType,
  status: value.status,
  executionMode: value.executionMode,
  nextRecommendedAction: value.nextRecommendedAction,
  recommendedPollAfterSeconds: value.recommendedPollAfterSeconds,
  pollRecommended: value.pollRecommended
}));

export const ControlPlaneAnswerCommandStatusSchema = z.object({
  ok: z.literal(true),
  commandId: BoundedIdSchema,
  commandType: z.literal("codex_answer_pending_interaction"),
  status: CommandStatus,
  result: z.unknown().optional(),
  resultIncluded: z.boolean().optional(),
  resultTruncated: z.boolean().optional(),
  recommendedPollAfterSeconds: z.number().int().nonnegative().max(86_400),
  pollRecommended: z.boolean()
});

export const ControlPlaneErrorResponseSchema = z.object({
  ok: z.literal(false).optional(),
  error: z.object({
    code: z.string().min(1).max(200),
    message: z.string().min(1).max(20_000),
    retryable: z.boolean().optional()
  }).passthrough()
}).passthrough();

export type ControlPlaneHealth = z.infer<typeof ControlPlaneHealthResponseSchema>;
export type ControlPlanePreflight = z.infer<typeof ControlPlanePreflightResponseSchema>;
export type ControlPlaneOperation = z.infer<typeof ControlPlaneOperationResponseSchema>;
export type ControlPlanePendingInteractions = z.infer<typeof ControlPlanePendingInteractionsResponseSchema>;
export type ControlPlanePendingInteraction = ControlPlanePendingInteractions["interactions"][number];
export type ControlPlanePendingInteractionStatus = z.infer<typeof PendingInteractionStatusSchema>;
export type ControlPlaneInteractionAnswer = z.input<typeof ControlPlaneInteractionAnswerSchema>;
export type ControlPlaneCommandAck = z.infer<typeof ControlPlaneCommandAckSchema>;
export type ControlPlaneAnswerAcknowledgement = z.infer<typeof ControlPlaneAnswerAcknowledgementSchema>;
