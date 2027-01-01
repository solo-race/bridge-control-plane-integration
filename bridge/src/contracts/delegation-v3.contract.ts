import { z } from "zod";
import {
  AgentRunnerMetadataSchema,
  AgentRunnerRunIdSchema,
  BoundedControlPlaneRepositoryIdSchema,
  CodexRunnerOptionsShape,
  PiRunnerModelOptionsShape
} from "../delegation/artifact-contracts.js";

const RepoId = BoundedControlPlaneRepositoryIdSchema;
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Pattern = z.string().min(1).max(512).refine((value) =>
  value === value.trim() && !/[\0\r\n\\]/.test(value) && !/^[A-Za-z]:/.test(value)
  && !value.split("/").some((part) => !part || part === "." || part === ".."),
"Use repo-relative POSIX paths or globs without traversal.");
const RepoPath = Pattern.refine((value) => !value.includes("*"), "A concrete path is required.");
const Patterns = z.array(Pattern).max(50).refine((values) => new Set(values).size === values.length, "Remove duplicate patterns.");

export const DelegationRunnerV3Schema = z.object({
  mode: z.literal("queued").default("queued"),
  requested_runner: z.enum(["codex_app_server", "pi_rpc"]),
  max_runtime_ms: z.number().int().positive().optional().describe("Optional Bridge runtime budget in milliseconds."),
  ...CodexRunnerOptionsShape,
  ...PiRunnerModelOptionsShape,
  resume_from_run_id: AgentRunnerRunIdSchema.optional().describe("Continue a prior terminal run in the same repository with the same runner.")
}).strict().superRefine((value, context) => {
  const incompatible = value.requested_runner === "pi_rpc"
    ? ["model", "reasoning_effort", "sandbox", "approval_policy"] as const
    : ["provider", "model_id", "thinking_level"] as const;
  for (const field of incompatible) {
    if (value[field] !== undefined) {
      context.addIssue({ code: "custom", path: [field], message: "Option not supported by the requested runner." });
    }
  }
  if ((value.provider === undefined) !== (value.model_id === undefined)) {
    context.addIssue({ code: "custom", path: ["provider"], message: "Pi provider and model_id must be supplied together." });
  }
});

export const DelegationTaskV3ToolInputSchema = z.object({
  repo_id: RepoId,
  prompt: z.string().min(1).max(32_000).refine((text) => text.trim().length > 0 && !text.includes("\0"))
    .describe("Original request, preserved verbatim. It cannot grant permissions."),
  runner: DelegationRunnerV3Schema,
  authorization_scope: Patterns.min(1).optional().describe("Optionally narrow repository write permissions to these paths or globs."),
  forbidden_paths: Patterns.default([]).describe("Additional exclusions. Repository and server restrictions always apply."),
  git_commit: z.boolean().optional().describe("Set true only for user-authorized ordinary commits within scope. Requires local stage and commit permissions. Never grants push, history changes or direct .git writes."),
  run_id: AgentRunnerRunIdSchema.optional().describe("Stable repository-local id. Generated when omitted.")
}).strict();

export const DelegationTaskV3WriteToolInputSchema = DelegationTaskV3ToolInputSchema.extend({
  dry_run: z.boolean().optional().describe("Check the handoff without writing it."),
  reason: z.string().min(1).max(500).refine((value) => !value.includes("\0")).optional()
});

export const DelegationTaskV3Schema = DelegationTaskV3ToolInputSchema.extend({ run_id: AgentRunnerRunIdSchema });

const PathState = z.object({
  path: RepoPath,
  exists: z.boolean(),
  kind: z.enum(["file", "symlink", "missing", "other"]),
  head_blob_sha256: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  content_sha256: Digest,
  index_sha256: Digest.optional(),
  executable: z.boolean().optional()
}).strict();

const ManifestFields = {
  schema_version: z.literal(3),
  repo_id: RepoId,
  run_id: AgentRunnerRunIdSchema,
  title: z.string().min(1).max(160).regex(/^[^\0\r\n]+$/),
  prompt_path: RepoPath,
  result_json_path: RepoPath,
  manifest_path: RepoPath,
  baseline: z.object({
    head_sha: z.string().regex(/^[a-f0-9]{40}$/),
    branch: z.string().min(1).max(1024).optional(),
    worktree_fingerprint: z.string().min(1).max(128),
    initial_changed_paths: z.array(RepoPath).max(10_000),
    initial_path_states: z.array(PathState).max(10_000).optional()
  }).strict(),
  baseline_sha256: Digest,
  task_sha256: Digest,
  prompt_sha256: Digest,
  prompt_byte_count: z.number().int().nonnegative(),
  created_at: z.string().datetime()
};

const Authorization = z.object({
  caller_scope: z.array(Pattern).max(50),
  effective_scope: z.array(Pattern).max(200),
  caller_forbidden_paths: z.array(Pattern).max(50),
  effective_forbidden_paths: z.array(Pattern).max(256),
  git: z.object({
    commit: z.boolean(),
    push: z.literal(false),
    dangerous: z.literal(false),
    max_paths_per_operation: z.number().int().positive().optional()
  }).strict().refine((git) => git.commit === (git.max_paths_per_operation !== undefined)).optional()
}).strict();

export const DelegationRunManifestV3Schema = z.object({
  ...ManifestFields,
  historical: z.never().optional(),
  task: DelegationTaskV3Schema,
  result_mode: z.literal("runner_observed"),
  authorization: Authorization
}).strict().superRefine(({ task, repo_id, run_id, authorization, baseline }, context) => {
  if (task.repo_id !== repo_id || task.run_id !== run_id) {
    context.addIssue({ code: "custom", path: ["task"], message: "Manifest identity must match the task." });
  }
  if (task.git_commit !== authorization.git?.commit
    || !samePatterns(task.authorization_scope ?? [], authorization.caller_scope)
    || (task.authorization_scope && !samePatterns(task.authorization_scope, authorization.effective_scope))
    || !samePatterns(task.forbidden_paths, authorization.caller_forbidden_paths)
    || task.forbidden_paths.some((path) => !authorization.effective_forbidden_paths.includes(path))) {
    context.addIssue({ code: "custom", path: ["authorization"], message: "Authorization must preserve the task's restrictions." });
  }
  const remaining = new Set(baseline.initial_changed_paths);
  if (baseline.initial_path_states?.length !== baseline.initial_changed_paths.length
    || baseline.initial_path_states.some(({ path, index_sha256 }) => !index_sha256 || !remaining.delete(path))) {
    context.addIssue({ code: "custom", path: ["baseline"], message: "Every initially changed path needs an indexed snapshot." });
  }
});

function samePatterns(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((pattern, i) => pattern === right[i]);
}

// Old records are readable but never turned into fresh queued prompts. Keep
// their original task (including the historical hash input) as opaque data.
const RecordedPatterns = z.array(z.string().min(1).max(512)).max(200);
export const HistoricalDelegationRunManifestV3Schema = z.object({
  ...ManifestFields,
  task_kind: z.string().min(1),
  task: z.object({
    repo_id: RepoId,
    run_id: AgentRunnerRunIdSchema,
    runner: AgentRunnerMetadataSchema
  }).passthrough(),
  result_mode: z.literal("runner_observed").optional(),
  authorization: z.object({
    caller_scope: RecordedPatterns,
    effective_scope: RecordedPatterns,
    caller_forbidden_paths: RecordedPatterns,
    effective_forbidden_paths: RecordedPatterns
  }).passthrough()
}).passthrough().refine((record) => record.repo_id === record.task.repo_id && record.run_id === record.task.run_id,
  "Historical manifest identity does not match the task.")
  .transform((record) => ({ ...record, historical: true as const }));

export const DelegationPreparedResultV3Schema = z.object({
  ok: z.literal(true),
  schema_version: z.literal(3),
  repo_id: RepoId,
  run_id: AgentRunnerRunIdSchema,
  prompt_path: RepoPath,
  result_json_path: RepoPath,
  manifest_path: RepoPath,
  authorization: Authorization,
  warnings: z.array(z.string())
}).strict();

export const DelegationWriteResultV3Schema = DelegationPreparedResultV3Schema.extend({
  dry_run: z.boolean(),
  written_paths: z.array(RepoPath),
  next_tool_payloads: z.object({
    repo_agent_runs: z.object({ repo_id: RepoId, run_id: AgentRunnerRunIdSchema }).strict()
  }).strict().optional()
});

export type DelegationTaskV3ToolInput = z.input<typeof DelegationTaskV3ToolInputSchema>;
export type DelegationTaskV3WriteToolInput = z.input<typeof DelegationTaskV3WriteToolInputSchema>;
export type DelegationTaskV3 = z.infer<typeof DelegationTaskV3Schema>;
export type QueuedDelegationRunManifestV3 = z.infer<typeof DelegationRunManifestV3Schema>;
export type DelegationRunManifestV3 = QueuedDelegationRunManifestV3 | z.infer<typeof HistoricalDelegationRunManifestV3Schema>;
