import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ignore from "ignore";
import type { DelegationRunManifestV3, DelegationTaskV3, QueuedDelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { codexRunPaths } from "./codex-run-paths.js";
import { globCovers, matchesGlob } from "./glob-service.js";
import { isHardSecretPath } from "./ignore-engine.js";
import { OperationsPolicy, type OperationsPolicyConfig } from "./operations-policy.js";
import { checkParents, validateRepoPath } from "./path-sandbox.js";
import { WritePolicy, type WritePolicyConfig } from "./write-policy.js";

type Authorization = QueuedDelegationRunManifestV3["authorization"];

const RESERVED = [
  ".env*", ".git", ".git/**", ".chatgpt", ".chatgpt/**",
  "**/node_modules/**", "**/dist/**", "**/coverage/**", "**/test-results/**"
];

function matchesAnyPattern(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesGlob(path, pattern));
}

// WritePolicy uses gitignore semantics (including nested matches and case
// folding). Apply those exclusions as well as the narrower POSIX task globs.
function forbiddenMatcher(patterns: string[]) {
  const denied = ignore().add(patterns.filter((pattern) => !pattern.startsWith("!")));
  return (path: string) => isHardSecretPath(path) || denied.ignores(path) || matchesAnyPattern(path, patterns);
}

export function createDelegationPathFilter(authorization: Authorization) {
  const forbidden = forbiddenMatcher(authorization.effective_forbidden_paths);
  return (path: string) => matchesAnyPattern(path, authorization.effective_scope) && !forbidden(path);
}

function allowedPattern(parent: string, child: string): boolean {
  // The write matcher treats a trailing /** as the whole subtree. For
  // segment wildcards require containment, not a match against a sample file.
  return parent === "**" || parent === "**/*"
    || (parent.endsWith("/**") && !parent.slice(0, -3).includes("*") && child.startsWith(parent.slice(0, -2)))
    || globCovers(parent, child);
}

async function checkScopePath(root: string, pattern: string) {
  validateRepoPath(pattern);
  // Check fixed ancestors even when the final file doesn't exist yet.
  const wildcard = pattern.indexOf("*");
  if (wildcard !== -1) {
    await checkParents(root, pattern.slice(0, wildcard) + "_", "allow_missing");
    return;
  }
  const canonical = await checkParents(root, pattern, "allow_missing");
  const target = await lstat(join(canonical, pattern)).catch((error) => {
    if (!isNotFoundError(error)) throw error;
  });
  if (target?.isSymbolicLink()) {
    throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "Delegation cannot authorize a symbolic link.");
  }
}

export async function resolveDelegationAuthorization(
  root: string,
  task: DelegationTaskV3,
  policy: WritePolicy,
  operations?: OperationsPolicyConfig
): Promise<Authorization> {
  const paths = codexRunPaths(task.run_id);
  for (const path of [paths.promptPath, paths.manifestPath]) {
    policy.assertAllowed({ action: "write", path, bytes: 0 });
  }
  const { allowed_globs, denied_globs } = policy.config;
  const forbidden = [...new Set([...RESERVED, ...denied_globs, ...task.forbidden_paths])];
  const denied = forbiddenMatcher(forbidden);
  // A gitignore negation can punch a hole inside an allowed subtree. Such a
  // policy must use explicit, concrete paths checked by WritePolicy instead.
  const grants = allowed_globs.some((glob) => glob.startsWith("!")) ? [] : allowed_globs
    .filter((glob) => !glob.startsWith("#") && !/[?[\]\\]/.test(glob)
      && !glob.split("/").some((part) => part !== "**" && part.includes("**")))
    .map((glob) => glob.replace(/^\//, "").replace(/\/$/, "/**"));
  const scope = task.authorization_scope ?? grants.filter((pattern) => !denied(pattern));
  for (const pattern of scope) {
    policy.assertAllowed({ action: "write", path: pattern, bytes: 0 });
    if (denied(pattern)) {
      throw new RepoReaderError("WRITE_DENIED_GLOB", "The requested scope contains a forbidden path.");
    }
    if (pattern.includes("*") && !grants.some((parent) => allowedPattern(parent, pattern))) {
      throw new RepoReaderError("WRITE_NOT_ALLOWED_GLOB", "The requested scope exceeds repository write permissions.");
    }
    await checkScopePath(root, pattern);
  }
  // Scope entries are globs, not a list of staged files. Apply the limit to
  // actual paths in each commit, not to the number of granted patterns.
  const git = task.git_commit === undefined ? undefined : resolveGitGrant(task.git_commit, scope, operations);
  return {
    caller_scope: task.authorization_scope ?? [],
    effective_scope: scope,
    caller_forbidden_paths: task.forbidden_paths,
    effective_forbidden_paths: forbidden,
    ...(git ? { git } : {})
  };
}

function resolveGitGrant(commit: boolean, scope: string[], operations?: OperationsPolicyConfig): Authorization["git"] {
  if (!commit) return { commit, push: false, dangerous: false };
  const config = new OperationsPolicy(operations).config;
  if (!config.enabled || !config.git_stage_enabled || !config.git_commit_enabled || !scope.length) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED",
      "git_commit requires a writable task scope and local operations.enabled, git_stage_enabled and git_commit_enabled.");
  }
  return { commit, push: false, dangerous: false, max_paths_per_operation: config.max_paths_per_operation };
}

// Recompute against current local policy immediately before a new submission.
// A hand-edited manifest, a changed config or a swapped symlink cannot turn a
// stored prompt into a new write grant.
export async function assertDelegationAuthorization(
  root: string,
  manifest: DelegationRunManifestV3,
  writes?: WritePolicyConfig,
  operations?: OperationsPolicyConfig
): Promise<void> {
  if (manifest.historical || !isDeepStrictEqual(
    await resolveDelegationAuthorization(root, manifest.task, new WritePolicy(writes), operations), manifest.authorization
  )) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Delegation authorization no longer matches repository policy.");
  }
}
