import { DEFAULT_OPERATIONS_POLICY, type GIT_PUSH_MODES, hasShipOperations } from "../policies/operations-defaults.js";
import { RepoReaderError } from "../runtime/errors.js";

export type OperationsPolicyConfig = {
  enabled?: boolean;
  git_branch_enabled?: boolean;
  git_stage_enabled?: boolean;
  git_commit_enabled?: boolean;
  git_push_mode?: typeof GIT_PUSH_MODES[number];
  validation_enabled?: boolean;
  validation_test_path_globs?: string[];
  validation_profiles?: Partial<Record<"test" | "build" | "lint" | "typecheck" | "smoke" | "all", { runner: "make"; target: string }>>;
  max_paths_per_operation?: number;
  cleanup_enabled?: boolean;
  cleanup_allowed_globs?: string[];
};

type EffectiveOperationsPolicy = {
  enabled: boolean;
  git_branch_enabled: boolean;
  git_stage_enabled: boolean;
  git_commit_enabled: boolean;
  git_push_mode: typeof GIT_PUSH_MODES[number];
  validation_enabled: boolean;
  validation_test_path_globs: string[];
  validation_profiles: Partial<Record<"test" | "build" | "lint" | "typecheck" | "smoke" | "all", { runner: "make"; target: string }>>;
  max_paths_per_operation: number;
  cleanup_enabled: boolean;
  cleanup_allowed_globs: string[];
};

export class OperationsPolicy {
  readonly config: EffectiveOperationsPolicy;

  constructor(config: OperationsPolicyConfig = {}) {
    this.config = {
      enabled: config.enabled ?? DEFAULT_OPERATIONS_POLICY.enabled,
      git_branch_enabled: config.git_branch_enabled ?? DEFAULT_OPERATIONS_POLICY.git_branch_enabled,
      git_stage_enabled: config.git_stage_enabled ?? DEFAULT_OPERATIONS_POLICY.git_stage_enabled,
      git_commit_enabled: config.git_commit_enabled ?? DEFAULT_OPERATIONS_POLICY.git_commit_enabled,
      // Existing ship registrations authorize normal pushes, never history rewrites.
      git_push_mode: hasShipOperations(config) ? config.git_push_mode ?? "normal" : "disabled",
      validation_enabled: config.validation_enabled ?? DEFAULT_OPERATIONS_POLICY.validation_enabled,
      validation_test_path_globs: config.validation_test_path_globs ?? [],
      validation_profiles: config.validation_profiles ?? {},
      max_paths_per_operation: config.max_paths_per_operation ?? DEFAULT_OPERATIONS_POLICY.max_paths_per_operation,
      cleanup_enabled: config.cleanup_enabled ?? DEFAULT_OPERATIONS_POLICY.cleanup_enabled,
      cleanup_allowed_globs: config.cleanup_allowed_globs ?? [...DEFAULT_OPERATIONS_POLICY.cleanup_allowed_globs]
    };
  }

  assertStageAllowed(paths: string[]): void {
    this.assertEnabled();
    if (!this.config.git_stage_enabled) {
      throw new RepoReaderError("GIT_STAGE_DISABLED", "Git staging operations are disabled for this repository.");
    }
    this.assertPathCount(paths);
  }

  assertCommitAllowed(paths: string[]): void {
    this.assertEnabled();
    if (!this.config.git_commit_enabled) {
      throw new RepoReaderError("GIT_COMMIT_DISABLED", "Git commit operations are disabled for this repository.");
    }
    this.assertPathCount(paths);
  }

  assertPushAllowed(force = false): void {
    const mode = this.config.git_push_mode;
    if (mode === "disabled" || (force && mode !== "force-with-lease")) {
      throw new RepoReaderError("OPERATIONS_DISABLED", mode === "disabled"
        ? "Git push is disabled for this repository."
        : "A forced push requires operations.git_push_mode=force-with-lease.");
    }
  }

  assertRestoreAllowed(paths: string[]): void {
    this.assertEnabled();
    this.assertPathCount(paths);
  }

  assertCleanupAllowed(paths: string[]): void {
    this.assertEnabled();
    if (!this.config.cleanup_enabled) {
      throw new RepoReaderError("CLEANUP_DISABLED", "Cleanup operations are disabled for this repository.");
    }
    if (paths.length === 0) {
      throw new RepoReaderError("CLEANUP_PATHS_REQUIRED", "At least one explicit cleanup path is required.");
    }
    this.assertPathCount(paths);
  }

  assertValidationAllowed(): void {
    this.assertEnabled();
    if (!this.config.validation_enabled) {
      throw new RepoReaderError("VALIDATION_DISABLED", "Repository validation is disabled for this repository.");
    }
  }

  private assertEnabled(): void {
    if (!this.config.enabled) {
      throw new RepoReaderError("OPERATIONS_DISABLED", "Repository operations are disabled for this repository.");
    }
  }

  private assertPathCount(paths: string[]): void {
    if (paths.length === 0) {
      throw new RepoReaderError("GIT_OPERATION_PATHS_REQUIRED", "At least one explicit path is required.");
    }
    if (paths.length > this.config.max_paths_per_operation) {
      throw new RepoReaderError("GIT_OPERATION_TOO_MANY_PATHS", `Too many paths for one operation: ${paths.length}`);
    }
  }
}
