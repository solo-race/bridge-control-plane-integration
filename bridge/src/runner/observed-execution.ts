import type { QueuedDelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { type RunnerExecution } from "../delegation/artifact-contracts.js";
import { writeSafeRunJson } from "../delegation/safe-artifact.js";
import { PRIVATE_KEY_MARKER } from "../policies/secret-patterns.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { sha256 } from "../runtime/sha256.js";
import { serviceEvent } from "../runtime/telemetry.js";
import { isRunMetadata } from "../policies/delegation-control-artifacts.js";
import { isRepoRelativeFilePath } from "../policies/repo-relative-file-path.js";
import { createDelegationPathFilter } from "../services/codex-task-policy.js";
import { runGitBounded } from "../services/git-exec.js";
import { gitPathStateChanged, GitService, type GitPathState } from "../services/git-service.js";
import { IgnoreEngine } from "../services/ignore-engine.js";
import { uniqueSorted } from "../services/unique.js";
import type { SubmittedDelegationRun } from "./delegation-consumer-types.js";
import type { TerminalTransition } from "./delegation-observation.js";

const MAX_REPORT_CHARS = 16_384;
const MAX_PATCH_BYTES = 256 * 1024;
const MAX_FILES = 100;

function testOutcome(evidence: RunnerExecution["evidence"]): RunnerExecution["tests"] {
  const tests = evidence?.actions.filter((action) => action.kind === "command" && action.test !== null) ?? [];
  const earlier = evidence?.truncated ? evidence.earlierTests ?? "unknown" : "not_observed";
  if (earlier === "failed" || tests.some(({ outcome, exitCode }) => outcome === "failed" || (exitCode !== null && exitCode !== 0))) return "failed";
  if (earlier === "unknown" || !tests.length) return earlier;
  return tests.every(({ outcome, exitCode }) => outcome === "succeeded" && exitCode === 0) ? "passed" : "unknown";
}

// Include previously dirty files that became clean, or whose staged version
// alone changed. New manifests have an indexed state for every dirty path.
export function indexedBaselineDrift(manifest: QueuedDelegationRunManifestV3, current: GitPathState[]): string[] {
  const states = new Map(current.map((state) => [state.path, state]));
  return manifest.baseline.initial_path_states!
    .filter((state) => gitPathStateChanged(state, states.get(state.path), true))
    .map((state) => state.path);
}

// Bound the JSON representation (also used for artifact hashes) and the
// pathspec command line on Windows. Do not expose unauthorized patch data.
function snapshotPaths(manifest: QueuedDelegationRunManifestV3, paths: string[], warnings: string[]) {
  const allowed = createDelegationPathFilter(manifest.authorization);
  const ignore = new IgnoreEngine();
  const visible = paths.filter((path) => isRepoRelativeFilePath(path) && allowed(path) && !ignore.isIgnored(path) && !ignore.isSensitiveCandidate(path)
    && redactSensitiveText(path) === path && Buffer.byteLength(path) <= 512);
  if (visible.length !== paths.length) warnings.push("RUNNER_PATHS_FILTERED");
  let bytes = 0;
  const selected = visible.slice(0, MAX_FILES);
  const end = selected.findIndex((path) => {
    bytes += Buffer.byteLength(JSON.stringify(path)) + 6;
    return bytes > 24 * 1024;
  });
  if (end >= 0) selected.length = end;
  if (selected.length < visible.length) warnings.push("AGENT_RUN_STATUS_PATHS_TRUNCATED");
  return selected;
}

async function snapshotChanges(
  { root, run }: SubmittedDelegationRun,
  states: GitPathState[],
  count: number,
  refreshLease: () => Promise<void>
) {
  const base = run.manifest.baseline.head_sha;
  const selected = states.map(({ path }) => path);
  // Capture the complete staged and worktree comparisons to the same base.
  // Untracked and binary outputs have digests, not arbitrary raw bytes.
  const patch = async (staged: boolean) => {
    if (!selected.length) return "";
    const result = await runGitBounded({
      root,
      args: ["--literal-pathspecs", "diff", "--raw", "-z", "--patch", "--submodule=short",
        "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
        ...(staged ? ["--cached"] : []), base, "--", ...selected],
      max_stdout_bytes: MAX_PATCH_BYTES, allow_stdout_truncation: true,
      env: { PATH: process.env.PATH ?? "", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
    });
    if (result.stdout_truncated) return null;
    if (!result.stdout) return "";
    // Even literal Git pathspecs recurse when a file becomes a directory.
    // Check the actual path list from this same diff before saving any bytes.
    // With renames off, --raw -z is a series of metadata/path pairs.
    const end = result.stdout.indexOf("\0\0");
    if (end < 0) return null;
    const records = result.stdout.slice(0, end).split("\0");
    if (records.length % 2 || records.some((value, i) => i % 2 && !selected.includes(value))) return null;
    const patchText = result.stdout.slice(end + 2);
    if (patchText.match(PRIVATE_KEY_MARKER) || redactSensitiveText(patchText) !== patchText
      || Buffer.byteLength(JSON.stringify(patchText)) > MAX_PATCH_BYTES) return null;
    return patchText;
  };
  const [worktree, index] = await Promise.all([patch(false), patch(true)]);
  const truncated = selected.length < count || worktree === null || index === null;
  const snapshot = { base, truncated, worktree, index, states };
  // Git inspection may outlast our lease. Never overwrite another owner's
  // frozen snapshot after a takeover.
  await refreshLease();
  await writeSafeRunJson(root, `${run.run_dir}/runner.diff.json`, snapshot);
  return { sha256: sha256(JSON.stringify(snapshot, null, 2) + "\n"), truncated, changed_count: count };
}

/** Evidence collection cannot change the execution outcome or synthesize a model result. */
export async function terminalEvidence(
  subject: SubmittedDelegationRun, outcome: TerminalTransition, refreshLease: () => Promise<void>
) {
  const { root, run, operation } = subject;
  const { baseline } = run.manifest;
  const warnings: string[] = [];
  const evidence = operation.executionEvidence ?? null;
  const report = redactSensitiveText(operation.finalReport?.text ?? "").replaceAll("\0", "").trim();
  const execution: RunnerExecution = {
    operation_status: operation.status,
    trusted_terminal: operation.reconciliationState?.trustedTerminal === true,
    outcome,
    process_exit_code: operation.executionObservation?.process?.exitCode ?? null,
    session_result: operation.sessionResult ?? null,
    evidence,
    tests: testOutcome(evidence),
    report: report.match(PRIVATE_KEY_MARKER) ? "[REDACTED_SECRET]" : report.slice(0, MAX_REPORT_CHARS) || null,
    report_truncated: !!operation.finalReport?.truncated || report.length > MAX_REPORT_CHARS,
    git_diff: null, artifacts: []
  };

  const fields = {
    execution,
    head_before: baseline.head_sha,
    head_after: null as string | null,
    worktree_fingerprint_before: baseline.worktree_fingerprint,
    worktree_fingerprint_after: null as string | null,
    changed_paths: [] as string[]
  };
  const git = new GitService(root);
  let warning = "CODEX_GIT_EVIDENCE_UNAVAILABLE";
  try {
    const status = await git.status();
    fields.head_after = status.head_sha;
    if (baseline.branch !== undefined && baseline.branch !== status.branch) {
      // Another checkout selection can have the same HEAD but unrelated files.
      warnings.push("CODEX_BASELINE_BRANCH_MISMATCH");
      return { fields, warnings };
    }
    const [fingerprint, committed, current] = await Promise.all([
      git.worktreeFingerprint(status.files),
      git.committedPathsSince(baseline.head_sha, status.head_sha),
      git.pathStates(baseline.initial_changed_paths, true)
    ]);
    fields.worktree_fingerprint_after = fingerprint;
    if (committed === undefined) {
      // HEAD changed to unrelated history. A diff would include other work.
      warnings.push("CODEX_BASELINE_HEAD_MISMATCH");
      return { fields, warnings };
    }
    const initial = new Set(baseline.initial_changed_paths);
    const added = status.files.flatMap(({ original_path, path }) => original_path ? [original_path, path] : [path])
      .filter((path) => !path.endsWith("/") && !initial.has(path) && !isRunMetadata(path));
    const paths = uniqueSorted([...added, ...indexedBaselineDrift(run.manifest, current), ...committed]);
    fields.changed_paths = snapshotPaths(run.manifest, paths, warnings);
    warning = "RUNNER_DIFF_UNAVAILABLE";
    // A patch command or snapshot write can fail even though the original
    // bytes were observed. Keep their digests available for verified transfer.
    const states = await git.pathStates(fields.changed_paths, true);
    execution.artifacts = states.filter((state) => state.kind === "file")
      .map(({ path, content_sha256 }) => ({ path, sha256: content_sha256 }));
    execution.git_diff = await snapshotChanges(subject, states, paths.length, refreshLease);
    if (execution.git_diff.truncated) warnings.push("RUNNER_DIFF_TRUNCATED");
  } catch (error) {
    warnings.push(warning);
    serviceEvent("runner_evidence_error", {
      run_id: run.run_id, repo_id: run.repo_id, operation_id: operation.operationId, warning
    }, error);
  }
  return { fields, warnings };
}
