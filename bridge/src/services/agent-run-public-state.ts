import type { DelegationRunRecord, DelegationRunStore } from "../delegation/run-store.js";
import { isArtifactReadError } from "../runtime/errors.js";
import {
  AgentRunnerStatusSchema,
  type AgentRunnerMetadata,
  type AgentRunnerStatus
} from "../delegation/artifact-contracts.js";
import { isRepoRelativeFilePath } from "../policies/repo-relative-file-path.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { planeTerminalOutcome } from "../runner/control-plane-contracts.js";

const MAX_PUBLIC_CHANGED_PATHS = 100;
const MAX_PUBLIC_WARNINGS = 100;

function sanitizeAgentRunStatus(status: AgentRunnerStatus, warnings: string[]): AgentRunnerStatus {
  const changedPaths = status.changed_paths.filter(isSafeRepoPath).slice(0, MAX_PUBLIC_CHANGED_PATHS);
  if (changedPaths.length !== status.changed_paths.length) warnings.push("AGENT_RUN_STATUS_PATHS_TRUNCATED");
  const validationArtifact = status.validation?.artifact_path;
  const safeValidationArtifact = validationArtifact && isSafeRepoPath(validationArtifact) ? validationArtifact : null;
  if (validationArtifact && !safeValidationArtifact) warnings.push("AGENT_RUN_STATUS_ARTIFACT_OMITTED");
  const safeFields = {
    started_at: sanitizeAgentRunScalar(status.started_at, 100),
    updated_at: sanitizeAgentRunScalar(status.updated_at, 100)!,
    completed_at: sanitizeAgentRunScalar(status.completed_at, 100),
    head_before: sanitizeAgentRunScalar(status.head_before, 200),
    head_after: sanitizeAgentRunScalar(status.head_after, 200),
    worktree_fingerprint_before: sanitizeAgentRunScalar(status.worktree_fingerprint_before, 500),
    worktree_fingerprint_after: sanitizeAgentRunScalar(status.worktree_fingerprint_after, 500),
    validation_profile: sanitizeAgentRunScalar(status.validation?.profile ?? null, 100),
    commit_sha: sanitizeAgentRunScalar(status.commit?.commit_sha ?? null, 200)
  };
  if (statusFieldsChanged(status, safeFields)) warnings.push("AGENT_RUN_STATUS_FIELDS_SANITIZED");
  return AgentRunnerStatusSchema.parse({
    ...status,
    ...(status.execution ? {
      execution: {
        ...status.execution,
        report: sanitizeAgentRunScalar(status.execution.report, 16_384),
        artifacts: status.execution.artifacts.filter(({ path }) => isSafeRepoPath(path))
      }
    } : {}),
    started_at: safeFields.started_at,
    updated_at: safeFields.updated_at,
    completed_at: safeFields.completed_at,
    head_before: safeFields.head_before,
    head_after: safeFields.head_after,
    worktree_fingerprint_before: safeFields.worktree_fingerprint_before,
    worktree_fingerprint_after: safeFields.worktree_fingerprint_after,
    changed_paths: changedPaths,
    ...(status.validation ? { validation: { ...status.validation, profile: safeFields.validation_profile, artifact_path: safeValidationArtifact } } : {}),
    ...(status.commit ? { commit: { ...status.commit, commit_sha: safeFields.commit_sha } } : {}),
    warnings: status.warnings.slice(0, MAX_PUBLIC_WARNINGS).map((warning) => redactSensitiveText(warning).slice(0, 500))
  });
}

export function publicAgentRunnerMetadata(metadata: AgentRunnerMetadata, warnings: string[]): AgentRunnerMetadata {
  if (metadata.mode === "manual") {
    if (Object.keys(metadata).some((key) => key !== "mode")) warnings.push("AGENT_RUN_MANUAL_METADATA_IGNORED");
    return { mode: "manual" };
  }
  if (!metadata.requested_runner) warnings.push("AGENT_RUN_QUEUED_RUNNER_MISSING");
  return {
    mode: "queued",
    ...(metadata.requested_runner ? { requested_runner: metadata.requested_runner } : {}),
    ...(metadata.sandbox ? { sandbox: metadata.sandbox } : {}),
    ...(metadata.approval_policy ? { approval_policy: metadata.approval_policy } : {}),
    ...(metadata.resume_from_run_id === undefined ? {} : { resume_from_run_id: metadata.resume_from_run_id }),
    ...(metadata.auto_start === undefined ? {} : { auto_start: metadata.auto_start }),
    ...(metadata.max_runtime_ms === undefined ? {} : { max_runtime_ms: metadata.max_runtime_ms }),
    ...(metadata.commit_after_green === undefined ? {} : { commit_after_green: metadata.commit_after_green })
  };
}

export function boundedAgentRunWarnings(warnings: readonly string[]): string[] {
  const unique = [...new Set(warnings)];
  return unique.length <= MAX_PUBLIC_WARNINGS
    ? unique
    : [...unique.slice(0, MAX_PUBLIC_WARNINGS - 1), "AGENT_RUN_WARNINGS_TRUNCATED"];
}

export function sanitizeAgentRunScalar(value: string | null | undefined, maxLength: number): string | null {
  return value === null || value === undefined ? null : redactSensitiveText(value).slice(0, maxLength);
}

function statusFieldsChanged(
  status: AgentRunnerStatus,
  safe: {
    started_at: string | null;
    updated_at: string;
    completed_at: string | null;
    head_before: string | null;
    head_after: string | null;
    worktree_fingerprint_before: string | null;
    worktree_fingerprint_after: string | null;
    validation_profile: string | null;
    commit_sha: string | null;
  }
): boolean {
  return safe.started_at !== status.started_at
    || safe.updated_at !== status.updated_at
    || safe.completed_at !== status.completed_at
    || safe.head_before !== status.head_before
    || safe.head_after !== status.head_after
    || safe.worktree_fingerprint_before !== status.worktree_fingerprint_before
    || safe.worktree_fingerprint_after !== status.worktree_fingerprint_after
    || safe.validation_profile !== (status.validation?.profile ?? null)
    || safe.commit_sha !== (status.commit?.commit_sha ?? null);
}

function isSafeRepoPath(value: string): boolean {
  return isRepoRelativeFilePath(value) && value.length <= 512 && redactSensitiveText(value) === value;
}

// Missing status means not yet claimed. A present but invalid modern status
// means unknown, not a fresh task waiting in the queue.
export async function readBoundStatus(store: DelegationRunStore, record: DelegationRunRecord, warnings: string[]): Promise<AgentRunnerStatus | null | undefined> {
  const modern = record.manifest.schema_version === 3 && !record.manifest.historical;
  const invalid = modern ? null : undefined;
  try {
    const status = await store.readStatus(record.run_id);
    if (!status) return undefined;
    if (status.repo_id !== record.repo_id || status.run_id !== record.run_id) {
      warnings.push("AGENT_RUN_STATUS_ID_MISMATCH");
      return invalid;
    }
    if (
      status.manifest_version !== record.manifest.schema_version
      || (record.manifest.schema_version === 3 && record.runner.mode === "queued" && status.runner !== record.runner.requested_runner)
      || status.prompt_path !== record.prompt_path
      || status.result_json_path !== record.result_json_path
      || status.legacy_result_path !== record.legacy_result_path
    ) {
      warnings.push("AGENT_RUN_STATUS_PATH_MISMATCH");
      return invalid;
    }
    const execution = status.execution;
    if (modern && (execution ? execution.outcome !== status.status
        || planeTerminalOutcome(execution.operation_status, execution.trusted_terminal,
          execution.outcome === "timed_out" ? "timed_out" : "interrupted") !== execution.outcome
        : ["completed", "committed", "blocked_verification", "blocked_policy", "canceled"].includes(status.status))) {
      warnings.push("AGENT_RUN_STATUS_INVALID");
      return invalid;
    }
    return sanitizeAgentRunStatus(status, warnings);
  } catch (error) {
    if (!isArtifactReadError(error)) throw error;
    warnings.push("AGENT_RUN_STATUS_INVALID");
    return invalid;
  }
}
