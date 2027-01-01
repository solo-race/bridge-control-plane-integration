import { z } from "zod";
import type { GitReviewInput, GitReviewResult } from "../contracts/git-review.contract.js";
import { ValidationSummarySchema } from "../contracts/validation.contract.js";
import { readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { AGENT_RUNNER_RUNS_DIR } from "../policies/delegation-control-artifacts.js";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { isArtifactReadError, RepoReaderError } from "../runtime/errors.js";
import { IgnoreEngine } from "./ignore-engine.js";
import { GitService } from "./git-service.js";
import { validateRepoPath } from "./path-sandbox.js";

type StatusFile = GitReviewResult["changed_paths"][number];

const LATEST_VALIDATION_PATH = ".chatgpt/validation/latest.json";
const LatestValidationSchema = ValidationSummarySchema.extend({
  artifact_path: z.string()
}).refine((value) => value.artifact_path === `.chatgpt/validation/${value.validation_id}/result.json`);

export class GitReviewService {
  private readonly ignoreEngine = new IgnoreEngine();

  constructor(private readonly root: string) {}

  async review(input: GitReviewInput): Promise<GitReviewResult> {
    const git = new GitService(this.root);
    const detail = input.detail ?? "compact";
    const scopePaths = input.paths ? [...new Set(input.paths.map((path) => validateRepoPath(path)))].sort() : undefined;
    const scopeSet = scopePaths ? new Set(scopePaths) : undefined;
    const status = await git.status();
    const changedPathsAll = status.files.map((file) => ({
      ...file,
      status: classifyStatus(file.index, file.worktree),
      staged: file.index !== " " && file.index !== "?",
      unstaged: file.worktree !== " " || file.index === "?"
    }));
    const changedPaths = scopeSet ? changedPathsAll.filter((path) => scopeSet.has(path.path)) : changedPathsAll;
    const diffCandidatePaths = [...new Set(changedPaths
      .filter((path) => path.status !== "untracked")
      .map((path) => path.path))].sort();
    const maxFiles = input.max_files ?? diffCandidatePaths.length;
    const selectedDiffPaths = diffCandidatePaths.slice(0, maxFiles);
    const [unstagedDiff, stagedDiff, worktreeFingerprint] = await Promise.all([
      git.diff({ paths: selectedDiffPaths }, status.files),
      git.diff({ staged: true, paths: selectedDiffPaths }, status.files),
      git.worktreeFingerprint(status.files)
    ]);
    const diffSummaryTruncated = stagedDiff.truncated || unstagedDiff.truncated || selectedDiffPaths.length < diffCandidatePaths.length;
    const warnings = [...stagedDiff.warnings, ...unstagedDiff.warnings];
    if (scopeSet) {
      warnings.push("REVIEW_SCOPE_APPLIED");
      if (changedPaths.length < changedPathsAll.length) {
        warnings.push("REVIEW_SCOPE_OMITTED_CHANGED_PATHS");
      }
      if (new Set(changedPaths.map(({ path }) => path)).size < scopeSet.size) {
        warnings.push("REVIEW_SCOPE_PATHS_NOT_CHANGED");
      }
    }
    if (diffSummaryTruncated) {
      warnings.push("DIFF_SUMMARY_TRUNCATED");
    }
    if (status.clean) {
      warnings.push("NO_CHANGES");
    }
    if (changedPaths.some((path) => path.status === "untracked")) {
      warnings.push("UNTRACKED_PATHS_REVIEWED_FOR_STAGING");
    }

    const excludedPaths: Array<{ path: string; reason: string }> = [];
    const recommendedStagePaths: string[] = [];
    const stagedPaths: string[] = [];
    let hasStagedExcludedPaths = false;
    let hasUntrackedExcludedPaths = false;
    for (const entry of changedPaths) {
      const { path, staged, unstaged, status } = entry;
      const exclusion = this.exclusionReason(entry);
      if (exclusion) {
        excludedPaths.push({ path, reason: exclusion });
        hasStagedExcludedPaths ||= staged;
        hasUntrackedExcludedPaths ||= status === "untracked";
      } else if (staged) {
        stagedPaths.push(path);
      } else if (unstaged) {
        recommendedStagePaths.push(path);
      }
    }
    stagedPaths.sort();
    if (hasUntrackedExcludedPaths) warnings.push("UNTRACKED_PATHS_EXCLUDED");
    const validation = await this.readValidation(input.repo_id, status.head_sha, worktreeFingerprint);
    if (validation.status === "stale") {
      warnings.push("VALIDATION_STALE");
    }
    if (validation.status === "failed") {
      warnings.push("VALIDATION_FAILED");
    }
    if (validation.status === "missing" && !status.clean) {
      warnings.push("VALIDATION_MISSING");
    }
    if (validation.focused) {
      warnings.push("VALIDATION_FOCUSED");
    }

    const stagePaths = [...new Set(recommendedStagePaths)].sort();
    const expectedCommitPaths = [...new Set([...stagedPaths, ...stagePaths])].sort();
    const suggestedCommitMessage = suggestCommitMessage(expectedCommitPaths);
    const nextToolPayloads: GitReviewResult["next_tool_payloads"] = {};

    if (stagePaths.length > 0) {
      nextToolPayloads.repo_write_stage_dry_run = {
        repo_id: input.repo_id,
        paths: stagePaths,
        expected_head_sha: status.head_sha,
        dry_run: true
      };
      nextToolPayloads.repo_write_stage_actual = {
        repo_id: input.repo_id,
        paths: stagePaths,
        expected_head_sha: status.head_sha,
        dry_run: false
      };
      if (stagedPaths.length === 0 && !hasStagedExcludedPaths) {
        nextToolPayloads.repo_write_stage_commit_dry_run = {
          repo_id: input.repo_id,
          paths: stagePaths,
          message: suggestedCommitMessage,
          expected_head_sha: status.head_sha,
          dry_run: true
        };
        nextToolPayloads.repo_write_stage_commit_actual = {
          repo_id: input.repo_id,
          paths: stagePaths,
          message: suggestedCommitMessage,
          expected_head_sha: status.head_sha,
          dry_run: false
        };
      }
    }

    if (expectedCommitPaths.length > 0) {
      nextToolPayloads.repo_write_commit_dry_run = {
        repo_id: input.repo_id,
        message: suggestedCommitMessage,
        expected_head_sha: status.head_sha,
        expected_staged_paths: expectedCommitPaths,
        dry_run: true
      };
    }

    const canonicalNextToolPayloads: GitReviewResult["next_tool_payloads"] = {};
    if (nextToolPayloads.repo_write_stage_commit_actual) {
      canonicalNextToolPayloads.repo_write_stage_commit = nextToolPayloads.repo_write_stage_commit_actual;
    }
    if (stagePaths.length === 0 && stagedPaths.length > 0 && !hasStagedExcludedPaths) {
      canonicalNextToolPayloads.repo_write_commit = {
        repo_id: input.repo_id,
        message: suggestedCommitMessage,
        expected_head_sha: status.head_sha,
        expected_staged_paths: expectedCommitPaths,
        dry_run: false
      };
    }
    const selectedNextToolPayloads = detail === "full"
      ? { ...nextToolPayloads, ...canonicalNextToolPayloads }
      : canonicalNextToolPayloads;

    return {
      ok: true,
      detail,
      branch: status.branch,
      head_sha: status.head_sha,
      clean: status.clean,
      changed_paths: changedPaths,
      diff_summary: {
        file_count: diffCandidatePaths.length,
        truncated: diffSummaryTruncated,
        files: summarizeDiffFiles(stagedDiff, unstagedDiff)
      },
      recommendation: {
        recommended_stage_paths: stagePaths,
        excluded_paths: excludedPaths,
        suggested_commit_message: suggestedCommitMessage,
        warnings
      },
      validation,
      next_tool_payloads: input.mode === "commit_plan" && !status.clean ? selectedNextToolPayloads : {}
    };
  }

  private exclusionReason(path: StatusFile): string | undefined {
    if (path.path.endsWith("/")) return "NESTED_CHECKOUT_EXCLUDED";
    if (isLocalCodexArtifactPath(path.path)) {
      return "LOCAL_CODEX_ARTIFACT_EXCLUDED";
    }
    if (this.ignoreEngine.isSensitiveCandidate(path.path)) {
      return "SECRET_CANDIDATE_REQUIRES_MANUAL_REVIEW";
    }
    if (this.ignoreEngine.isIgnored(path.path)) {
      return "GENERATED_PATH_EXCLUDED";
    }
    if (path.status === "deleted") {
      return "DELETED_PATH_REQUIRES_EXPLICIT_REVIEW";
    }
    if (path.status === "renamed") {
      return "RENAMED_PATH_REQUIRES_EXPLICIT_REVIEW";
    }
    return undefined;
  }

  private async readValidation(repoId: string, headSha: string, worktreeFingerprint: string): Promise<GitReviewResult["validation"]> {
    let latest: z.infer<typeof LatestValidationSchema>;
    try {
      const raw = await readSafeRunArtifact(this.root, LATEST_VALIDATION_PATH, DEFAULT_LIMITS.max_bytes_per_file);
      if (raw === undefined) return { status: "missing" };
      latest = LatestValidationSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (!isArtifactReadError(error)) throw error;
      throw new RepoReaderError("VALIDATION_ERROR", "Latest validation evidence is malformed or unreadable.", {
        diagnostics: { path: LATEST_VALIDATION_PATH }
      });
    }
    const stale = latest.repo_id !== repoId || latest.head_sha !== headSha
      || (latest.worktree_fingerprint ?? "clean") !== worktreeFingerprint;
    return {
      status: stale ? "stale" : latest.status === "skipped" ? "missing" : latest.status,
      validation_status: latest.status,
      validation_id: latest.validation_id,
      profile: latest.profile,
      ...(latest.focused ? { focused: true } : {}),
      ...(latest.test_paths ? { test_paths: latest.test_paths } : {}),
      ...(latest.head_sha ? { head_sha: latest.head_sha } : {}),
      ...(latest.worktree_fingerprint ? { worktree_fingerprint: latest.worktree_fingerprint } : {}),
      artifact_path: latest.artifact_path
    };
  }
}

function classifyStatus(index: string, worktree: string): StatusFile["status"] {
  if (index === "?" && worktree === "?") {
    return "untracked";
  }
  if (index === "R" || worktree === "R") {
    return "renamed";
  }
  if (index === "D" || worktree === "D") {
    return "deleted";
  }
  if (index === "A" || worktree === "A") {
    return "added";
  }
  if (index === "M" || worktree === "M") {
    return "modified";
  }
  return "unknown";
}

function isLocalCodexArtifactPath(path: string): boolean {
  return path.startsWith(`${AGENT_RUNNER_RUNS_DIR}/`);
}

type GitDiff = Awaited<ReturnType<GitService["diff"]>>;

function summarizeDiffFiles(staged: GitDiff, unstaged: GitDiff) {
  const byPath = new Map<string, { path: string; status?: string; hunk_count: number }>();
  for (const { files } of [staged, unstaged]) {
    for (const { path, status, hunks } of files) {
      const existing = byPath.get(path);
      if (existing) {
        existing.status ??= status;
        existing.hunk_count += hunks.length;
      } else {
        byPath.set(path, { path, status, hunk_count: hunks.length });
      }
    }
  }
  return Array.from(byPath.values(), (file) => ({
    ...file,
    summary: `${file.status ?? "modified"} ${file.path} (${file.hunk_count} hunks)`
  }));
}

function suggestCommitMessage(paths: string[]): string {
  if (paths.length === 0) {
    return "No changes to commit";
  }
  if (paths.every((path) => path.startsWith("docs/") || path.startsWith(".chatgpt/"))) {
    return "Update docs";
  }
  if (paths.some((path) => path.startsWith("src/tools/"))) {
    return "Update tool surface";
  }
  if (paths.some((path) => path.startsWith("src/services/") || path.startsWith("src/contracts/"))) {
    return "Update write tooling";
  }
  if (paths.some((path) => path.startsWith("tests/"))) {
    return "Update tests";
  }
  return "Update reviewed files";
}
