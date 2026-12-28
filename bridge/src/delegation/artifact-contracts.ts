import { z } from "zod";
import {
  ControlPlaneExecutionEvidenceSchema,
  ControlPlaneObservationSchema,
  ControlPlaneOperationStatusValueSchema,
  ControlPlaneRunnerSchema,
  ControlPlaneSessionResultSchema
} from "../runner/control-plane-contracts.js";

export { AGENT_RUNNER_RUNS_DIR } from "../policies/delegation-control-artifacts.js";

// Per internal handoff (prompt or manifest), not a generic file-read limit.
export const MAX_HANDOFF_BYTES = 512 * 1024;

/**
 * Maximum runs one repository's supervisor record may list as admission-blocked.
 * Both the schema and every writer share it, so a publication can never produce
 * a record the parser would reject.
 */
export const MAX_BLOCKED_ADMISSION_RUNS = 50;

export const BoundedControlPlaneRepositoryIdSchema = z.string()
  .min(1)
  .max(200)
  .refine((value) => !/[\0\r\n]/.test(value), "Control-plane ids must not contain control characters.");
export const BoundedControlPlaneIdentitySchema = z.string()
  .min(1)
  .max(1_024)
  .refine((value) => !/[\0\r\n]/.test(value), "Control-plane ids must not contain control characters.");

export const AgentRunnerRunIdSchema = z.string()
  .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z-[a-z0-9][a-z0-9-]{0,79}$/);

export const AgentRunnerNameSchema = z.enum([
  "opencode_sdk",
  "opencode_server",
  "codex_sdk",
  "codex_app_server",
  "pi_rpc"
]);

const RunnerOptionSchema = z.string().min(1).max(500)
  // eslint-disable-next-line no-control-regex -- Reject control characters in runner options.
  .regex(/^[^\s\u0000-\u001f\u007f-\u009f]+$/u, "Use a single value without whitespace or control characters.");

export const CodexRunnerOptionsShape = {
  model: RunnerOptionSchema.optional()
    .describe("Codex model ID for this queued task. Omit to preserve the current model behavior."),
  reasoning_effort: RunnerOptionSchema.optional()
    .describe("Codex reasoning effort for this queued task. Omit to preserve the current reasoning behavior."),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional()
    .describe("Requested Codex sandbox for this task. Omit for runtime defaults. Does not change repository authorization."),
  approval_policy: z.enum(["never", "on-request", "on-failure", "untrusted"]).optional()
    .describe("Requested Codex approval policy for this task. Omit for runtime defaults.")
};

export const PiRunnerModelOptionsShape = {
  provider: RunnerOptionSchema.optional().describe("Pi provider; supply together with model_id."),
  model_id: RunnerOptionSchema.optional().describe("Pi model ID; supply together with provider."),
  thinking_level: RunnerOptionSchema.optional().describe("Pi thinking level. Omit to keep the Pi default.")
};

export const AgentRunnerMetadataSchema = z.object({
  mode: z.enum(["manual", "queued"]).default("manual"),
  requested_runner: AgentRunnerNameSchema.optional(),
  resume_from_run_id: AgentRunnerRunIdSchema.optional(),
  ...CodexRunnerOptionsShape,
  ...PiRunnerModelOptionsShape,
  max_runtime_ms: z.number().int().positive().optional(),
  // Read-only compatibility for v1 runner metadata.
  validation_profile: z.string().min(1).optional(),
  // Scheduling hints, not execution or commit authority.
  auto_start: z.boolean().optional(),
  commit_after_green: z.boolean().optional()
}).strict();

const AgentRunnerLifecycleStatusSchema = z.enum([
  "pending",
  "claimed",
  "running",
  "awaiting_input",
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
]);

export const TERMINAL_RUNNER_STATUSES: ReadonlySet<z.infer<typeof AgentRunnerLifecycleStatusSchema>> = new Set([
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
]);

const AgentRunnerValidationStateSchema = z.object({
  status: z.enum(["missing", "skipped", "passed", "failed"]),
  profile: z.string().min(1).nullable().default(null),
  artifact_path: z.string().min(1).nullable().default(null)
}).strict();

const AgentRunnerCommitStateSchema = z.object({
  attempted: z.boolean(),
  allowed: z.boolean(),
  status: z.enum(["skipped", "committed", "failed"]),
  commit_sha: z.string().nullable().default(null)
}).strict();

const CodexReviewPayloadSchema = z.object({
  repo_id: z.string().min(1),
  run_id: AgentRunnerRunIdSchema
}).strict();

const LegacyShipReviewPayloadSchema = z.object({
  repo_id: z.string().min(1),
  paths: z.array(z.string()).max(100)
}).strict();

export const LegacyAgentRunnerStatusV1Schema = z.object({
  schema_version: z.literal(1).default(1),
  repo_id: z.string().min(1),
  run_id: AgentRunnerRunIdSchema,
  runner: AgentRunnerNameSchema,
  status: AgentRunnerLifecycleStatusSchema,
  revision: z.number().int().nonnegative().default(0),
  started_at: z.string().max(64).datetime().nullable().default(null),
  updated_at: z.string().max(64).datetime(),
  completed_at: z.string().max(64).datetime().nullable().default(null),
  prompt_path: z.string().min(1),
  result_path: z.string().min(1),
  result_found: z.boolean(),
  head_before: z.string().nullable().default(null),
  head_after: z.string().nullable().default(null),
  worktree_fingerprint_before: z.string().nullable().default(null),
  worktree_fingerprint_after: z.string().nullable().default(null),
  changed_paths: z.array(z.string()).default([]),
  validation: AgentRunnerValidationStateSchema,
  commit: AgentRunnerCommitStateSchema,
  review: z.object({
    repo_codex_review: CodexReviewPayloadSchema,
    repo_ship_review: LegacyShipReviewPayloadSchema,
    instructions: z.array(z.string().min(1).max(500)).max(4)
  }).strict().optional(),
  warnings: z.array(z.string()).default([])
}).strict();

const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

// A turn ending is independent of what was tested, the human decision and
// the repository's commit gate. Never infer one of these from another.
export const RunnerExecutionSchema = z.object({
  operation_status: ControlPlaneOperationStatusValueSchema,
  outcome: z.enum(["completed", "failed", "canceled", "unknown"]),
  process_exit_code: z.number().int().nullable(),
  session_result: ControlPlaneSessionResultSchema.nullable(),
  evidence: ControlPlaneExecutionEvidenceSchema.nullable(),
  tests: z.enum(["not_observed", "unknown", "passed", "failed"]),
  report: z.string().max(16_384).nullable(),
  report_truncated: z.boolean(),
  result_sha256: DigestSchema.nullable(),
  git_diff: z.object({
    sha256: DigestSchema,
    truncated: z.boolean(),
    changed_count: z.number().int().nonnegative()
  }).strict().nullable(),
  artifacts: z.array(z.object({
    path: z.string().min(1).max(512),
    sha256: DigestSchema
  }).strict()).max(100)
}).strict();
export type RunnerExecution = z.infer<typeof RunnerExecutionSchema>;

export const AgentRunnerStatusSchema = z.object({
  schema_version: z.literal(2).default(2),
  manifest_version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  review_requirement: z.enum(["product_required", "technical_only", "legacy_unavailable"]),
  repo_id: z.string().min(1),
  run_id: AgentRunnerRunIdSchema,
  runner: AgentRunnerNameSchema,
  status: AgentRunnerLifecycleStatusSchema,
  revision: z.number().int().nonnegative().default(0),
  started_at: z.string().max(64).datetime().nullable().default(null),
  updated_at: z.string().max(64).datetime(),
  completed_at: z.string().max(64).datetime().nullable().default(null),
  prompt_path: z.string().min(1),
  legacy_result_path: z.string().min(1).optional(),
  result_json_path: z.string().min(1),
  result_found: z.boolean(),
  execution: RunnerExecutionSchema.optional(),
  head_before: z.string().nullable().default(null),
  head_after: z.string().nullable().default(null),
  worktree_fingerprint_before: z.string().nullable().default(null),
  worktree_fingerprint_after: z.string().nullable().default(null),
  changed_paths: z.array(z.string()).default([]),
  validation: AgentRunnerValidationStateSchema,
  commit: AgentRunnerCommitStateSchema,
  review: z.object({
    repo_codex_review: CodexReviewPayloadSchema,
    legacy_repo_ship_review: LegacyShipReviewPayloadSchema.optional(),
    instructions: z.array(z.string().min(1).max(500)).max(4)
  }).strict().optional(),
  warnings: z.array(z.string()).default([])
}).strict().superRefine((value, context) => {
  if (value.manifest_version === 3) {
    if (value.legacy_result_path !== undefined) {
      context.addIssue({ code: "custom", path: ["legacy_result_path"], message: "Delegation v3 runner status cannot expose a legacy markdown result path." });
    }
    if (value.review_requirement === "legacy_unavailable") {
      context.addIssue({ code: "custom", path: ["review_requirement"], message: "Delegation v3 runner status requires an explicit product or technical review requirement." });
    }
  } else if (value.review_requirement !== "legacy_unavailable") {
    context.addIssue({ code: "custom", path: ["review_requirement"], message: "Historical runner status cannot claim a Delegation v3 review requirement." });
  }
});

/**
 * Identity of the process that owns a repository's supervisor state. It is a
 * bounded, free-form label so a deployment can be recognized without exposing
 * private control metadata: nothing derived from a run, a prompt, or an
 * upstream identity may be encoded here.
 */
const BoundedSupervisorPublisherIdSchema = z.string()
  .min(1)
  .max(200)
  .refine((value) => !/[\0\r\n]/.test(value), "Supervisor publisher ids must not contain control characters.");
const BoundedSupervisorPublisherPidSchema = z.number().int().positive();

/**
 * Per-repository supervisor evidence. Exactly one resolved status is published
 * per configured repository, with the daemon's own liveness (heartbeat) and
 * readiness, and an optional `publisher_id` naming the owning process.
 *
 * `publisher_id` and `publisher_pid` are absent on artifacts written by callers
 * that do not own a repository (tests and other tools), so a legacy artifact
 * stays readable and its heartbeat still decides liveness. `publisher_pid` is
 * local evidence for a local single-host deployment: it lets a successor prove
 * that a fresh-but-dead owner is gone instead of waiting out `stale_after_ms`.
 */
export const AgentRunnerSupervisorStateSchema = z.object({
  schema_version: z.literal(1).default(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  runner: AgentRunnerNameSchema,
  status: z.enum(["starting", "ready", "running", "degraded", "stopping", "stopped"]),
  revision: z.number().int().nonnegative().default(0),
  heartbeat_at: z.string().max(64).datetime(),
  updated_at: z.string().max(64).datetime(),
  last_scan_at: z.string().max(64).datetime().nullable().default(null),
  last_claimed_run_id: AgentRunnerRunIdSchema.nullable().default(null),
  active_run_id: AgentRunnerRunIdSchema.nullable().default(null),
  stale_after_ms: z.number().int().positive(),
  warnings: z.array(z.string().min(1).max(500)).max(20).default([]),
  /**
   * Runs whose bounded recovery window expired without authoritative terminal
   * evidence and whose upstream operation may therefore still be live. The
   * block is repository-wide: a possibly-live operation must not be replaced by
   * a second run against the same repository until an operator reconciles it,
   * so the runs listed here are exactly the ones no automatic pass may admit
   * work against. Only an explicit operator action removes an id.
   */
  blocked_run_ids: z.array(AgentRunnerRunIdSchema).max(MAX_BLOCKED_ADMISSION_RUNS).default([]),
  upstream_status: z.enum(["unknown", "healthy", "degraded"]).default("unknown"),
  publisher_id: BoundedSupervisorPublisherIdSchema.optional(),
  publisher_pid: BoundedSupervisorPublisherPidSchema.optional()
}).strict();

// Retain the complete v1 vocabulary for historical logs, including lifecycle events no longer emitted.
export const AgentRunnerEventTypeSchema = z.enum([
  "queued",
  "claimed",
  "started",
  "thread_started",
  "thread_resumed",
  "input_requested",
  "input_received",
  "heartbeat",
  "adapter_event",
  "result_detected",
  "validation_started",
  "validation_completed",
  "policy_blocked",
  "commit_started",
  "commit_completed",
  "completed",
  "failed",
  "timed_out",
  "canceled"
]);

const BoundedIsoTimestampSchema = z.string().max(64).datetime();
const BoundedInteractionTextSchema = z.string().min(1).max(2_000).refine(
  (value) => !value.includes("\0"),
  "NUL characters are not allowed."
);

const AgentQuestionIdSchema = z.string().regex(/^q-[a-z0-9][a-z0-9-]{0,63}$/);

const AgentTurnQuestionSchema = z.object({
  question_id: AgentQuestionIdSchema,
  prompt: BoundedInteractionTextSchema,
  options: z.array(z.string().min(1).max(500)).max(8).optional()
}).strict();

export const AgentTurnAnswerSchema = z.object({
  question_id: AgentQuestionIdSchema,
  answer: BoundedInteractionTextSchema
}).strict();

export const AgentRunnerSessionSchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  provider: AgentRunnerNameSchema,
  thread_id: BoundedControlPlaneIdentitySchema,
  turn_index: z.number().int().min(0).max(32),
  max_runtime_ms: z.number().int().positive().optional(),
  active_runtime_ms: z.number().int().nonnegative().default(0),
  last_consumed_reply_turn_index: z.number().int().min(1).max(32).nullable(),
  created_at: BoundedIsoTimestampSchema,
  updated_at: BoundedIsoTimestampSchema
}).strict();

/**
 * The durable checkpoint of one runner start attempt. Beyond the identity and
 * the runtime budget (Stage 7A), it is the restart-proof home of the bounded
 * recovery episode (Stage 7D): a transient control-plane failure and the window
 * it lives in are recorded here, so a process that restarts mid-episode resumes
 * the same window instead of opening a fresh one. The four `recovery_*` fields
 * are optional so every artifact written before Stage 7D stays readable.
 */
export const AgentRunnerAttemptSchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  provider: AgentRunnerNameSchema,
  operation: z.enum(["start", "resume"]),
  turn_index: z.number().int().min(0).max(32),
  state: z.enum(["in_flight", "settled"]),
  runtime_active_ms: z.number().int().nonnegative().default(0),
  runtime_active_at: BoundedIsoTimestampSchema.optional(),
  /** Transient failures recorded in the current recovery episode; 0 when healthy. */
  recovery_attempts: z.number().int().nonnegative().default(0),
  /** Absolute end of the episode, set by its first failure and never moved. */
  recovery_deadline_at: BoundedIsoTimestampSchema.optional(),
  /** Earliest instant the next recovery attempt may launch anything. */
  recovery_next_attempt_at: BoundedIsoTimestampSchema.optional(),
  /** Bounded code of the most recent transient failure; never free text. */
  recovery_last_code: z.string().min(1).max(200).optional(),
  started_at: BoundedIsoTimestampSchema,
  updated_at: BoundedIsoTimestampSchema
}).strict();

export const AgentInteractionQuestionSchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  turn_index: z.number().int().min(1).max(32),
  questions: z.array(AgentTurnQuestionSchema).min(1).max(3),
  created_at: BoundedIsoTimestampSchema
}).strict();

export const AgentInteractionReplySchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  turn_index: z.number().int().min(1).max(32),
  question_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  answers: z.array(AgentTurnAnswerSchema).min(1).max(3),
  created_at: BoundedIsoTimestampSchema
}).strict();

export const AgentRunnerEventSchema = z.object({
  schema_version: z.literal(1).default(1),
  repo_id: z.string().min(1),
  run_id: AgentRunnerRunIdSchema,
  event_type: AgentRunnerEventTypeSchema,
  timestamp: z.string().max(64).datetime(),
  summary: z.string().max(2000).optional()
}).strict();

export const AgentRunnerLockSchema = z.object({
  schema_version: z.literal(1).default(1),
  repo_id: z.string().min(1).max(128),
  run_id: AgentRunnerRunIdSchema,
  owner_id: z.string().min(1).max(128),
  lease_token: z.string().uuid(),
  // Older locks may include these hints; only updated_at determines staleness.
  pid: z.number().int().positive().nullable().optional(),
  hostname: z.string().min(1).max(255).nullable().optional(),
  acquired_at: z.string().max(64).datetime(),
  updated_at: z.string().max(64).datetime()
}).strict();

const DeliveryTimestampSchema = z.string().max(64).refine((value) => !Number.isNaN(Date.parse(value)));

export const AgentRunnerAnswerDeliverySchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  turn_index: z.number().int().min(1).max(32),
  question_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  operation_id: BoundedControlPlaneIdentitySchema,
  thread_id: BoundedControlPlaneIdentitySchema,
  turn_id: BoundedControlPlaneIdentitySchema,
  interaction_id: BoundedControlPlaneIdentitySchema,
  worker_command_id: BoundedControlPlaneIdentitySchema.optional(),
  state: z.enum(["intent", "acknowledged", "consumed", "uncertain"]),
  created_at: DeliveryTimestampSchema,
  updated_at: DeliveryTimestampSchema,
  diagnostic: z.string().min(1).max(500).refine((value) => !/[\0\r\n]/.test(value)).optional()
}).strict().refine((record) => Date.parse(record.updated_at) >= Date.parse(record.created_at));

const AgentRunnerControlPlaneProjectionQuestionSchema = AgentTurnQuestionSchema.extend({
  upstream_question_id: BoundedControlPlaneIdentitySchema
}).strict();

export const AgentRunnerControlPlaneProjectionSchema = z.object({
  operation_id: BoundedControlPlaneIdentitySchema,
  thread_id: BoundedControlPlaneIdentitySchema,
  turn_id: BoundedControlPlaneIdentitySchema,
  interaction_id: BoundedControlPlaneIdentitySchema,
  interaction_type: z.literal("user_input"),
  turn_index: z.number().int().min(1).max(32),
  created_at: BoundedIsoTimestampSchema,
  questions: z.array(AgentRunnerControlPlaneProjectionQuestionSchema).min(1).max(3)
}).strict().superRefine((value, context) => {
  for (const field of ["question_id", "upstream_question_id"] as const) {
    const ids = value.questions.map((question) => question[field]);
    const duplicate = ids.findIndex((id, index) => ids.indexOf(id) !== index);
    if (duplicate !== -1) {
      context.addIssue({ code: "custom", path: ["questions", duplicate, field], message: `Each projected ${field} must be unique.` });
    }
  }
});

// A local transport failure invalidates live claims but must not replace
// Plane's last observation or invent facts about the underlying process.
export const AgentRunnerObservationSchema = ControlPlaneObservationSchema.extend({
  communicationFailureAt: BoundedIsoTimestampSchema.optional()
}).strict();

export function formatClientRequestId(repoId: string, runId: string): string {
  return `gpt-repo:${repoId}:${runId}`;
}

export const AgentRunnerControlPlaneStateSchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  provider: ControlPlaneRunnerSchema,
  client_request_id: BoundedControlPlaneIdentitySchema,
  operation_type: z.enum(["start_chat", "send_message"]),
  resume_from_run_id: AgentRunnerRunIdSchema.optional(),
  resume_thread_id: BoundedControlPlaneIdentitySchema.optional(),
  // eslint-disable-next-line no-control-regex -- Persist only single-line titles without control characters.
  thread_name: z.string().min(1).max(200).refine((value) => !/[\x00-\x1f\x7f]/.test(value)).optional(),
  operation_id: BoundedControlPlaneIdentitySchema.nullable(),
  project_id: BoundedControlPlaneIdentitySchema.nullable(),
  pi_cwd_submission: z.literal(true).optional(),
  last_external_status: ControlPlaneOperationStatusValueSchema.nullable(),
  observation: AgentRunnerObservationSchema.optional(),
  observation_revision: z.number().int().nonnegative().optional(),
  projection: AgentRunnerControlPlaneProjectionSchema.optional(),
  created_at: BoundedIsoTimestampSchema,
  updated_at: BoundedIsoTimestampSchema
}).strict().superRefine((value, context) => {
  const expectedClientRequestId = formatClientRequestId(value.repo_id, value.run_id);
  if (value.client_request_id !== expectedClientRequestId) {
    context.addIssue({
      code: "custom",
      path: ["client_request_id"],
      message: "Control-plane client_request_id does not match the repository and run identity."
    });
  }
  if (value.provider === "pi_rpc" && value.operation_id !== null && value.project_id === null) {
    context.addIssue({ code: "custom", path: ["project_id"], message: "Pi requires an operation bound to a Control Plane project ID." });
  }
  if (value.pi_cwd_submission && (value.provider !== "pi_rpc" || value.operation_type !== "start_chat")) {
    context.addIssue({ code: "custom", path: ["pi_cwd_submission"], message: "Only a new Pi chat can submit by cwd alone." });
  }
  if (value.operation_type === "start_chat" ? value.resume_from_run_id !== undefined || value.resume_thread_id !== undefined
    : value.resume_from_run_id === undefined || value.resume_from_run_id === value.run_id
      || (value.operation_id !== null && value.resume_thread_id === undefined)
      || (value.resume_thread_id !== undefined && value.project_id === null)) {
    context.addIssue({ code: "custom", path: ["resume_from_run_id"], message: "Control-plane continuation identity is inconsistent." });
  }
  if (value.projection !== undefined && value.projection.operation_id !== value.operation_id) {
    context.addIssue({
      code: "custom",
      path: ["projection", "operation_id"],
      message: "Control-plane projection operation_id must match the bound operation."
    });
  }
});

export type AgentRunnerName = z.infer<typeof AgentRunnerNameSchema>;
export type AgentRunnerMetadata = z.infer<typeof AgentRunnerMetadataSchema>;
export type LegacyAgentRunnerStatusV1 = z.infer<typeof LegacyAgentRunnerStatusV1Schema>;
export type AgentRunnerStatus = z.infer<typeof AgentRunnerStatusSchema>;
export type AgentRunnerSupervisorState = z.infer<typeof AgentRunnerSupervisorStateSchema>;
export type AgentRunnerStatusInput = z.input<typeof AgentRunnerStatusSchema>;
export type AgentRunnerEvent = z.infer<typeof AgentRunnerEventSchema>;
export type AgentRunnerEventInput = z.input<typeof AgentRunnerEventSchema>;
export type AgentRunnerEventType = z.infer<typeof AgentRunnerEventTypeSchema>;
export type AgentRunnerLock = z.infer<typeof AgentRunnerLockSchema>;
export type AgentRunnerControlPlaneProjection = z.infer<typeof AgentRunnerControlPlaneProjectionSchema>;
export type AgentRunnerControlPlaneState = z.infer<typeof AgentRunnerControlPlaneStateSchema>;
export type AgentRunnerSession = z.infer<typeof AgentRunnerSessionSchema>;
export type AgentRunnerAttempt = z.infer<typeof AgentRunnerAttemptSchema>;
export type AgentInteractionQuestion = z.infer<typeof AgentInteractionQuestionSchema>;
export type AgentInteractionReply = z.infer<typeof AgentInteractionReplySchema>;
