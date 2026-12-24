import { z } from "zod";
import { ControlPlaneRunnerSchema } from "../runner/control-plane-contracts.js";
import { isAbsolute } from "node:path";
import { DEFAULT_OPERATIONS_POLICY, SHIP_VALIDATION_TEST_PATH_GLOBS } from "../policies/operations-defaults.js";
import { DEFAULT_WRITE_POLICY } from "../policies/write-defaults.js";

const PositiveIntSchema = z.number().int().positive();

/** Rejects path and identifier values that could smuggle extra lines or NUL bytes. */
export function hasControlCharacters(value: string): boolean {
  return value.includes("\u0000") || value.includes("\r") || value.includes("\n");
}

export const CodeIntelligenceConfigSchema = z.object({
  provider: z.literal("codebase_memory"),
  executable: z.string().min(1).refine(isAbsolute, "code_intelligence.executable must be an absolute path"),
  query_timeout_ms: PositiveIntSchema.max(60_000).default(3_000),
  index_timeout_ms: PositiveIntSchema.max(3_600_000).default(1_800_000)
}).strict();

export const WritePolicyConfigSchema = z.object({
  enabled: z.boolean().default(DEFAULT_WRITE_POLICY.enabled),
  allowed_globs: z.array(z.string()).default(DEFAULT_WRITE_POLICY.allowed_globs),
  denied_globs: z.array(z.string()).default(DEFAULT_WRITE_POLICY.denied_globs),
  max_bytes_per_write: PositiveIntSchema.default(DEFAULT_WRITE_POLICY.max_bytes_per_write)
}).strict();

const ValidationMakeProfileSchema = z.object({
  runner: z.literal("make"),
  target: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,80}$/)
}).strict();

const ValidationProfilesSchema = z.object({
  test: ValidationMakeProfileSchema.optional(),
  build: ValidationMakeProfileSchema.optional(),
  lint: ValidationMakeProfileSchema.optional(),
  typecheck: ValidationMakeProfileSchema.optional(),
  smoke: ValidationMakeProfileSchema.optional(),
  all: ValidationMakeProfileSchema.optional()
}).strict();

const OperationsPolicyConfigObjectSchema = z.object({
  enabled: z.boolean().default(DEFAULT_OPERATIONS_POLICY.enabled),
  git_stage_enabled: z.boolean().default(DEFAULT_OPERATIONS_POLICY.git_stage_enabled),
  git_commit_enabled: z.boolean().default(DEFAULT_OPERATIONS_POLICY.git_commit_enabled),
  validation_enabled: z.boolean().default(DEFAULT_OPERATIONS_POLICY.validation_enabled),
  validation_test_path_globs: z.array(z.string()).default([]),
  validation_profiles: ValidationProfilesSchema.optional(),
  max_paths_per_operation: PositiveIntSchema.default(DEFAULT_OPERATIONS_POLICY.max_paths_per_operation),
  cleanup_enabled: z.boolean().default(DEFAULT_OPERATIONS_POLICY.cleanup_enabled),
  cleanup_allowed_globs: z.array(z.string()).default(DEFAULT_OPERATIONS_POLICY.cleanup_allowed_globs)
}).strict();

export const OperationsPolicyConfigSchema = z.preprocess(
  migrateLegacyShipValidation,
  OperationsPolicyConfigObjectSchema
);

export const PiProjectIdSchema = z.string().trim().min(1).max(1_024).refine(
  (value) => !hasControlCharacters(value),
  "pi_project_id must not contain NUL, CR, or LF"
);

export const RepoConfigSchema = z.object({
  repo_id: z.string().min(1),
  display_name: z.string().min(1),
  root: z.string().min(1),
  pi_project_id: PiProjectIdSchema.optional(),
  allow_non_git: z.boolean().optional(),
  writes: WritePolicyConfigSchema.default(DEFAULT_WRITE_POLICY),
  operations: OperationsPolicyConfigSchema.default(DEFAULT_OPERATIONS_POLICY)
}).strict();

export const LimitsConfigSchema = z.object({
  max_files: PositiveIntSchema.optional(),
  max_bytes_per_file: PositiveIntSchema.optional(),
  max_total_bytes: PositiveIntSchema.optional(),
  max_search_results: PositiveIntSchema.optional(),
  max_tree_entries: PositiveIntSchema.optional(),
  max_task_inventory_files: PositiveIntSchema.optional(),
  max_task_inventory_tree_pages: PositiveIntSchema.optional(),
  max_task_inventory_file_bytes: PositiveIntSchema.optional(),
  max_project_brief_doc_bytes: PositiveIntSchema.optional(),
  max_depth: PositiveIntSchema.optional(),
  max_diff_bytes: PositiveIntSchema.optional()
}).strict();

const DelegationRunnerExecutableSchema = z.string().min(1).max(4096).refine(
  (value) => !hasControlCharacters(value),
  "delegation_runner.control_plane.executable must not contain NUL, CR, or LF"
);

export const DelegationRunnerRepoIdSchema = z.string().min(1).max(200).refine(
  (value) => !hasControlCharacters(value),
  "delegation_runner.repos entries must not contain NUL, CR, or LF"
);

export const DelegationRunnerControlPlaneConfigSchema = z.object({
  executable: DelegationRunnerExecutableSchema,
  call_timeout_ms: z.number().int().min(1).max(300_000).optional()
}).strict();

export const DelegationRunnerConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: ControlPlaneRunnerSchema.default("codex_app_server"),
  repos: z.array(DelegationRunnerRepoIdSchema).default([]),
  max_concurrent_tasks: PositiveIntSchema.default(1),
  control_plane: DelegationRunnerControlPlaneConfigSchema.optional(),
  scan_interval_ms: z.number().int().min(1_000).max(3_600_000).default(15_000),
  poll_interval_ms: z.number().int().min(1_000).max(600_000).default(5_000),
  heartbeat_interval_ms: z.number().int().min(1_000).max(600_000).default(30_000),
  supervisor_stale_after_ms: z.number().int().min(2_000).max(3_600_000).default(120_000)
}).strict();

export const RepoReaderConfigSchema = z.object({
  repos: z.array(RepoConfigSchema).default([]),
  limits: LimitsConfigSchema.default({}),
  code_intelligence: CodeIntelligenceConfigSchema.optional(),
  delegation_runner: DelegationRunnerConfigSchema.optional()
}).strict();

export type WritePolicyConfigDocument = z.input<typeof WritePolicyConfigSchema>;
export type OperationsPolicyConfigDocument = z.input<typeof OperationsPolicyConfigObjectSchema>;
export type RepoConfig = {
  repo_id: string;
  display_name: string;
  root: string;
  pi_project_id?: string;
  allow_non_git?: boolean;
  writes?: WritePolicyConfigDocument;
  operations?: OperationsPolicyConfigDocument;
};
export type RepoReaderConfig = {
  repos: RepoConfig[];
  limits: z.input<typeof LimitsConfigSchema>;
  code_intelligence?: z.input<typeof CodeIntelligenceConfigSchema>;
  delegation_runner?: DelegationRunnerConfigDocument;
};
export type DelegationRunnerConfigDocument = z.input<typeof DelegationRunnerConfigSchema>;
export type DelegationRunnerConfig = z.output<typeof DelegationRunnerConfigSchema>;
export type RepoReaderConfigDocument = z.input<typeof RepoReaderConfigSchema>;
/** Parsed project configuration with every schema default applied. */
export type ValidatedRepoReaderConfig = z.output<typeof RepoReaderConfigSchema>;

function migrateLegacyShipValidation(value: unknown): unknown {
  if (!isRecord(value) || Object.prototype.hasOwnProperty.call(value, "validation_enabled")) {
    return value;
  }
  const shipLike = operationEnabled(value, "enabled")
    && operationEnabled(value, "git_stage_enabled")
    && operationEnabled(value, "git_commit_enabled")
    && operationEnabled(value, "cleanup_enabled");
  if (!shipLike) return value;
  const configuredGlobs = value.validation_test_path_globs;
  return {
    ...value,
    validation_enabled: true,
    validation_test_path_globs: Array.isArray(configuredGlobs) && configuredGlobs.length > 0
      ? configuredGlobs
      : SHIP_VALIDATION_TEST_PATH_GLOBS
  };
}

function operationEnabled(
  value: Record<string, unknown>,
  field: "enabled" | "git_stage_enabled" | "git_commit_enabled" | "cleanup_enabled"
): boolean {
  return (value[field] ?? DEFAULT_OPERATIONS_POLICY[field]) === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
