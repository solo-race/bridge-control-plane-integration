import { DelegationResultV3Schema, type DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import type { RunnerExecution } from "../delegation/artifact-contracts.js";
import type { DelegationRunRecord } from "../delegation/run-store.js";
import { writeSafeRunJson } from "../delegation/safe-artifact.js";
import { findSecretValues, PRIVATE_KEY_MARKER } from "../policies/secret-patterns.js";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError } from "../runtime/errors.js";
import { hasFsErrorCode } from "../runtime/fs-helpers.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { matchesAnyPattern, sha256Text } from "../services/codex-task-policy.js";
import { runGitBounded } from "../services/git-exec.js";
import { GitService } from "../services/git-service.js";
import { IgnoreEngine } from "../services/ignore-engine.js";
import type { ControlPlaneOperation } from "./control-plane-contracts.js";

type ObservedRun = DelegationRunRecord & { manifest: DelegationRunManifestV3 };
const MAX_REPORT_CHARS = 16_384;
const MAX_PATCH_BYTES = 256 * 1024;
const MAX_FILES = 100;

// Optional evidence can be unavailable without invalidating a bound turn.
// Do not downgrade internal faults or unexpected I/O failures to warnings.
export function isGitEvidenceError(error: unknown): boolean {
  return error instanceof RepoReaderError
    ? ["GIT_ERROR", "SIZE_LIMIT_EXCEEDED", "PATH_TRAVERSAL_REJECTED", "ABSOLUTE_PATH_REJECTED"].includes(error.code)
    : hasFsErrorCode(error, "ENOENT", "EACCES", "EPERM");
}

function isArtifactWriteError(error: unknown): boolean {
  return error instanceof RepoReaderError
    ? error.code === "AGENT_RUN_ARTIFACT_INVALID"
    : hasFsErrorCode(error, "ENOENT", "EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT");
}

function executionOutcome(operation: ControlPlaneOperation): RunnerExecution["outcome"] {
  switch (operation.status) {
    case "completed": return operation.reconciliationState?.trustedTerminal === false ? "unknown" : "completed";
    case "failed":
    case "aborted": return "failed";
    case "cancelled":
    case "canceled":
    case "interrupted": return "canceled";
    default: return "unknown";
  }
}

function testOutcome(evidence: RunnerExecution["evidence"]): RunnerExecution["tests"] {
  const tests = evidence?.actions.filter((action) => action.kind === "command" && action.test !== null) ?? [];
  const earlier = evidence?.truncated ? evidence.earlierTests ?? "unknown" : "not_observed";
  if (earlier === "failed" || tests.some(({ outcome, exitCode }) => outcome === "failed" || (exitCode !== null && exitCode !== 0))) return "failed";
  if (earlier === "unknown" || !tests.length) return earlier;
  return tests.every(({ outcome, exitCode }) => outcome === "succeeded" && exitCode === 0) ? "passed" : "unknown";
}

// Match writeSafeRunJson's exact UTF-8 representation, not the agent's text.
function serialized(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

// The 256 KiB status record includes both changed_paths and artifact hashes.
// Limit each path list by its encoded size, leaving room for the report and
// command receipts. Review always uses the complete set or no receipt.
export function boundedStatusPaths(paths: string[]): string[] {
  let bytes = 0;
  const end = paths.findIndex((path) => {
    bytes += Buffer.byteLength(JSON.stringify(path)) + 6;
    return bytes > 48 * 1024;
  });
  return end < 0 ? paths : paths.slice(0, end);
}

async function snapshotChanges(root: string, run: ObservedRun, paths: string[]) {
  const { effective_scope: scope, effective_forbidden_paths: forbidden } = run.manifest.authorization;
  const ignore = new IgnoreEngine();
  const selected = boundedStatusPaths(paths.filter((path) => matchesAnyPattern(path, scope) && !matchesAnyPattern(path, forbidden)
    && !ignore.isIgnored(path) && !ignore.isSensitiveCandidate(path) && redactSensitiveText(path) === path
    && Buffer.byteLength(path) <= 512).slice(0, MAX_FILES));
  const base = run.manifest.baseline.head_sha;
  // A worktree patch alone misses staged-only changes. Untracked and binary
  // outputs are represented by file digests, never by arbitrary raw bytes.
  const patch = async (staged: boolean) => {
    if (!selected.length) return "";
    const result = await runGitBounded({
      root,
      args: ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
        ...(staged ? ["--cached"] : []), base, "--", ...selected],
      max_stdout_bytes: MAX_PATCH_BYTES, allow_stdout_truncation: true,
      env: { PATH: process.env.PATH ?? "", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
    });
    if (result.stdout_truncated || result.stdout.match(PRIVATE_KEY_MARKER) || findSecretValues(result.stdout).length) return null;
    return result.stdout;
  };
  const [states, worktree, index] = await Promise.all([
    new GitService(root).pathStates(selected, true), patch(false), patch(true)
  ]);
  const truncated = selected.length < paths.length || worktree === null || index === null;
  const snapshot = { base, truncated, worktree, index, states };
  await writeSafeRunJson(root, `${run.run_dir}/runner.diff.json`, snapshot);
  return {
    git_diff: { sha256: sha256Text(serialized(snapshot)), truncated, changed_count: paths.length },
    artifacts: states.filter((state) => state.kind === "file").map(({ path, content_sha256 }) => ({ path, sha256: content_sha256 }))
  };
}

/**
 * Write a compatibility receipt for review/lineage, never read it to decide
 * whether execution finished. The only narrative is the bound turn's report.
 */
export async function recordObservedExecution(
  root: string,
  run: ObservedRun,
  operation: ControlPlaneOperation,
  paths: string[] | undefined
): Promise<{ execution: RunnerExecution; warnings: string[] }> {
  const warnings: string[] = [];
  const evidence = operation.executionEvidence ?? null;
  const report = redactSensitiveText(operation.finalReport?.text ?? "").replaceAll("\0", "").trim();
  const execution: RunnerExecution = {
    operation_status: operation.status,
    outcome: executionOutcome(operation),
    process_exit_code: operation.executionObservation?.process?.exitCode ?? null,
    session_result: operation.sessionResult ?? null,
    evidence,
    tests: testOutcome(evidence),
    report: report.slice(0, MAX_REPORT_CHARS) || null,
    report_truncated: !!operation.finalReport?.truncated || report.length > MAX_REPORT_CHARS,
    result_sha256: null, git_diff: null, artifacts: []
  };
  if (paths) {
    try {
      Object.assign(execution, await snapshotChanges(root, run, paths));
      if (execution.git_diff?.truncated) warnings.push("RUNNER_DIFF_TRUNCATED");
    } catch (error) {
      if (!isGitEvidenceError(error) && !isArtifactWriteError(error)) throw error;
      warnings.push("RUNNER_DIFF_UNAVAILABLE");
    }
  }
  const commands = evidence?.actions.filter(({ kind }) => kind === "command") ?? [];
  const label = (action: typeof commands[number]) =>
    `${action.test ?? action.command ?? "command"}: ${action.outcome} (exit ${action.exitCode ?? "unknown"})`;
  const tests = commands.filter(({ test }) => test !== null).map(label);
  if (evidence?.truncated) tests.unshift(`Earlier test observations: ${evidence.earlierTests ?? "unknown"}`);
  const completed = execution.outcome === "completed";
  const summary = execution.report ?? `Runner execution: ${execution.outcome}. No final report was observed.`;
  const receipt = DelegationResultV3Schema.safeParse({
    schema_version: 3, repo_id: run.repo_id, run_id: run.run_id,
    status: completed ? "completed" : "blocked",
    summary, changed_files: paths ?? [],
    commands_run: commands.map(label), tests,
    scope_extension_required: [], blockers: completed ? [] : [`Runner execution: ${execution.outcome}.`], followups: []
  });
  // Do not publish a partial path list as if it were complete.
  const text = receipt.success ? serialized(receipt.data) : undefined;
  if (text && Buffer.byteLength(text) <= DEFAULT_LIMITS.max_bytes_per_file) {
    try {
      await writeSafeRunJson(root, run.result_json_path, receipt.data);
      execution.result_sha256 = sha256Text(text);
    } catch (error) {
      if (!isArtifactWriteError(error)) throw error;
      warnings.push("RUNNER_RECEIPT_WRITE_FAILED");
    }
  } else {
    warnings.push("RUNNER_RECEIPT_UNREPRESENTABLE");
  }
  return { execution, warnings };
}
