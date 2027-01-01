import { AGENT_RUNNER_RUNS_DIR } from "./delegation-control-artifacts.js";

export const DEFAULT_OPERATIONS_POLICY = {
  enabled: false,
  git_branch_enabled: false,
  git_stage_enabled: false,
  git_commit_enabled: false,
  validation_enabled: false,
  validation_test_path_globs: [],
  validation_profiles: {},
  max_paths_per_operation: 50,
  cleanup_enabled: false,
  cleanup_allowed_globs: [
    ".chatgpt/tool-tests/**",
    ".chatgpt/backups/**",
    ".chatgpt/audits/**",
    ".chatgpt/backlog/**",
    `${AGENT_RUNNER_RUNS_DIR}/**`,
    "coverage/**",
    "dist/**",
    "test-results/**"
  ]
};

export const SHIP_VALIDATION_TEST_PATH_GLOBS = ["tests/**", "**/*.test.ts", "**/*.spec.ts"];
export const GIT_PUSH_MODES = ["disabled", "normal", "force-with-lease"] as const;

// The CLI persists capabilities, not a mode name. Validation can be opted out of independently.
export function hasShipOperations(operations?: Partial<Record<
  "enabled" | "git_stage_enabled" | "git_commit_enabled" | "cleanup_enabled", unknown
>>): boolean {
  return operations?.enabled === true && operations.git_stage_enabled === true
    && operations.git_commit_enabled === true && operations.cleanup_enabled === true;
}
