import {
  type AgentRunnerStatus
} from "../delegation/artifact-contracts.js";
import {
  DelegationRunStore,
  type DelegationRunRecord
} from "../delegation/run-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import { correlateCodexReviewPaths, readReviewPathStates } from "../services/codex-review-evidence.js";
import { GitService } from "../services/git-service.js";
import type { SubmittedDelegationRun } from "./delegation-consumer-types.js";
import { recordObservedExecution } from "./observed-execution.js";
import { ResultFinalizer } from "./result-finalizer.js";
import type { ResultFinalizationDecision } from "./status-mapper.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";

export type PersistFinalizationDecisionInput = {
  root: string;
  run: DelegationRunRecord;
  decision: ResultFinalizationDecision;
};

export type GitEvidenceGateReason =
  | "baseline_head_mismatch"
  | "unattributed_paths"
  | "out_of_scope_paths"
  | "forbidden_paths"
  | "claimed_but_not_observed"
  | "observed_but_unreported"
  | "attribution_ambiguous_paths"
  | "git_unavailable";

type ScopeEvidence = ReturnType<typeof correlateCodexReviewPaths>;
type GitStatus = Awaited<ReturnType<GitService["status"]>>;
type DelegationV3RunRecord = DelegationRunRecord & { manifest: DelegationRunManifestV3 };

type GitEvidence = {
  status?: GitStatus;
  worktreeFingerprint?: string;
  scope: ScopeEvidence;
  gateReasons: GitEvidenceGateReason[];
};

const RESULT_DETECTED_SUMMARY = "Delegation v3 RESULT.json was detected and validated.";
const COMPLETED_SUMMARY = "Delegation v3 RESULT.json and Git evidence were verified.";
const AGENT_BLOCKED_SUMMARY = "Delegation v3 RESULT.json reports blocked work.";

export async function terminalEvidence({ root, run, operation }: SubmittedDelegationRun) {
  assertV3Run(run);
  const observed = run.manifest.result_mode === "runner_observed";
  const git = await captureGitEvidence(root, run, [], observed);
  const fields = gitStatusFields(run, git, observed);
  const warnings = gitEvidenceWarnings(git.gateReasons);
  if (!observed) return { fields, warnings };
  const { execution, warnings: recorded } = await recordObservedExecution(
    root, run, operation, git.status ? git.scope.newly_observed_paths : undefined
  );
  if (fields.changed_paths && fields.changed_paths.length < git.scope.newly_observed_paths.length) {
    warnings.push("AGENT_RUN_STATUS_PATHS_TRUNCATED");
  }
  return {
    fields: { ...fields, execution, result_found: execution.result_sha256 !== null },
    warnings: [...warnings, ...recorded],
    blocked: git.gateReasons.length > 0 || execution.outcome !== "completed"
  };
}

/** Old queued prompts retain their original completion protocol. */
export async function finalizeCompleted(subject: SubmittedDelegationRun): Promise<AgentRunnerStatus> {
  const { root, run } = subject;
  assertV3Run(run);
  if (!run.manifest.result_mode) {
    const decision = await new ResultFinalizer(root).finalize(run);
    return persistFinalizationDecision({ root, run, decision });
  }
  const store = new DelegationRunStore(root);
  const current = await store.readStatus(run.run_id);
  assertRunningStatus(run, current);
  const evidence = await terminalEvidence(subject);
  const status = evidence.blocked ? "blocked_verification" : "completed";
  const timestamp = new Date().toISOString();
  const result = await store.writeStatus({
    ...current,
    status,
    ...evidence.fields,
    revision: current.revision + 1,
    updated_at: timestamp,
    completed_at: timestamp,
    warnings: [...new Set([...current.warnings, ...evidence.warnings])]
  });
  const event = { repo_id: run.repo_id, run_id: run.run_id, timestamp };
  if (result.result_found) {
    await store.appendEvent({ ...event, event_type: "result_detected", summary: "Runner recorded an execution receipt." });
  }
  await store.appendEvent({
    ...event, event_type: evidence.blocked ? "adapter_event" : "completed",
    summary: evidence.blocked ? "Runner verification blocked. Inspect execution and Git evidence." : "Runner execution completed."
  });
  return result;
}

export async function persistFinalizationDecision(
  input: PersistFinalizationDecisionInput
): Promise<AgentRunnerStatus> {
  assertV3Run(input.run);
  if (input.run.manifest.result_mode) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Observed runs must finalize from a bound Plane operation.");
  }
  const store = new DelegationRunStore(input.root);
  const currentStatus = await store.readStatus(input.run.run_id);
  assertRunningStatus(input.run, currentStatus);

  if (input.decision.status === "verification_blocked") {
    const resultFound = input.decision.reason !== "missing_result";
    const resultDetected = input.decision.reason !== "missing_result";
    const gitEvidence = await captureGitEvidence(input.root, input.run, [], false);
    return persistTerminal({
      store,
      run: input.run,
      currentStatus,
      status: "blocked_verification",
      resultFound,
      warnings: [
        ...input.decision.warnings,
        ...gitEvidenceWarnings(gitEvidence.gateReasons)
      ],
      timestamp: new Date().toISOString(),
      gitEvidence,
      allowAttribution: false,
      events: [
        ...(resultDetected ? [{ eventType: "result_detected" as const, summary: RESULT_DETECTED_SUMMARY }] : []),
        {
          eventType: "adapter_event" as const,
          summary: verificationBlockedSummary(input.decision.reason)
        }
      ]
    });
  }

  const gitEvidence = await captureGitEvidence(input.root, input.run, input.decision.result.changed_files, true);
  const timestamp = new Date().toISOString();
  if (gitEvidence.gateReasons.length > 0) {
    return persistTerminal({
      store,
      run: input.run,
      currentStatus,
      status: "blocked_verification",
      resultFound: true,
      warnings: [
        ...input.decision.warnings,
        ...gitEvidenceWarnings(gitEvidence.gateReasons)
      ],
      timestamp,
      gitEvidence,
      allowAttribution: true,
      events: [
        { eventType: "result_detected", summary: RESULT_DETECTED_SUMMARY },
        {
          eventType: "adapter_event",
          summary: gitVerificationBlockedSummary(gitEvidence.gateReasons)
        }
      ]
    });
  }

  const terminalStatus = input.decision.status === "agent_blocked" ? "failed" as const : "completed" as const;
  return persistTerminal({
    store,
    run: input.run,
    currentStatus,
    status: terminalStatus,
    resultFound: true,
    warnings: input.decision.warnings,
    timestamp,
    gitEvidence,
    allowAttribution: true,
    events: [
      { eventType: "result_detected", summary: RESULT_DETECTED_SUMMARY },
      {
        eventType: terminalStatus,
        summary: terminalStatus === "completed" ? COMPLETED_SUMMARY : AGENT_BLOCKED_SUMMARY
      }
    ]
  });
}

type PersistTerminalInput = {
  store: DelegationRunStore;
  run: DelegationV3RunRecord;
  currentStatus: AgentRunnerStatus;
  status: "completed" | "failed" | "blocked_verification";
  resultFound: boolean;
  allowAttribution: boolean;
  warnings: readonly string[];
  timestamp: string;
  gitEvidence?: GitEvidence;
  events: readonly {
    eventType: "result_detected" | "completed" | "failed" | "adapter_event";
    summary: string;
  }[];
};

async function persistTerminal(input: PersistTerminalInput): Promise<AgentRunnerStatus> {
  const status = await input.store.writeStatus({
    ...input.currentStatus,
    status: input.status,
    revision: input.currentStatus.revision + 1,
    updated_at: input.timestamp,
    completed_at: input.timestamp,
    result_found: input.resultFound,
    ...gitStatusFields(input.run, input.gitEvidence, input.allowAttribution),
    warnings: [...new Set([...input.currentStatus.warnings, ...input.warnings])]
  });

  for (const event of input.events) {
    await input.store.appendEvent({
      repo_id: input.run.repo_id,
      run_id: input.run.run_id,
      event_type: event.eventType,
      timestamp: input.timestamp,
      summary: event.summary
    });
  }
  return status;
}

function gitStatusFields(run: DelegationV3RunRecord, evidence: GitEvidence | undefined, allowAttribution: boolean) {
  if (!evidence?.status || evidence.worktreeFingerprint === undefined) return {};
  const baseline = run.manifest.baseline;
  const changedPaths = run.manifest.result_mode
    ? boundedStatusPaths(evidence.scope.newly_observed_paths)
    : run.runner.requested_runner === "pi_rpc"
    ? evidence.gateReasons.includes("baseline_head_mismatch") ? [] : evidence.scope.newly_observed_paths
    : allowAttribution ? evidence.scope.attributed_paths : [];
  return {
    head_before: baseline.head_sha,
    head_after: evidence.status.head_sha,
    worktree_fingerprint_before: baseline.worktree_fingerprint,
    worktree_fingerprint_after: evidence.worktreeFingerprint,
    changed_paths: changedPaths
  };
}

// Leave room for the report, command receipts, and artifact hashes in the
// 256 KiB status record. Review always uses the complete observed path set.
function boundedStatusPaths(paths: string[]): string[] {
  let bytes = 0;
  const end = paths.findIndex((path) => {
    bytes += Buffer.byteLength(JSON.stringify(path)) + 6;
    return bytes > 48 * 1024;
  });
  return end < 0 ? paths : paths.slice(0, end);
}

async function captureGitEvidence(
  root: string,
  run: DelegationV3RunRecord,
  claimedPaths: readonly string[],
  enforceGate: boolean
): Promise<GitEvidence> {
  const git = new GitService(root);
  try {
    const [status, worktreeFingerprint] = await Promise.all([
      git.status(),
      git.worktreeFingerprint()
    ]);
    const committedPaths = await git.committedPathsSince(run.manifest.baseline.head_sha, status.head_sha);
    const currentPaths = status.files
      .flatMap((entry) => [entry.original_path, entry.path])
      .filter((path): path is string => Boolean(path))
      .concat(committedPaths ?? []);
    const currentPathStates = enforceGate || run.runner.requested_runner === "pi_rpc"
      ? await readReviewPathStates(git, run.manifest, currentPaths, claimedPaths) : undefined;
    const input = {
      runId: run.run_id,
      manifest: run.manifest,
      currentPaths,
      committedPaths,
      claimedPaths,
      currentPathStates
    };
    const observed = correlateCodexReviewPaths(input);
    // For runner-owned receipts, observed paths are the only claims. Retain
    // ambiguity checks for committed paths overlapping an unchanged baseline.
    const scope = run.manifest.result_mode
      ? correlateCodexReviewPaths({ ...input, claimedPaths: observed.newly_observed_paths })
      : observed;
    const gateReasons = enforceGate ? gitGateReasons(scope) : [];
    if (committedPaths === undefined) gateReasons.push("baseline_head_mismatch");
    return { status, worktreeFingerprint, scope, gateReasons };
  } catch {
    return {
      scope: emptyScopeEvidence(),
      gateReasons: ["git_unavailable"]
    };
  }
}

function gitGateReasons(scope: ScopeEvidence): GitEvidenceGateReason[] {
  const reasons: GitEvidenceGateReason[] = [];
  if (scope.unattributed_paths.length > 0) reasons.push("unattributed_paths");
  if (scope.out_of_scope_paths.length > 0) reasons.push("out_of_scope_paths");
  if (scope.forbidden_paths.length > 0) reasons.push("forbidden_paths");
  if (scope.claimed_but_not_observed.length > 0) reasons.push("claimed_but_not_observed");
  if (scope.observed_but_unreported.length > 0) reasons.push("observed_but_unreported");
  if (scope.attribution_ambiguous_paths.length > 0) reasons.push("attribution_ambiguous_paths");
  return reasons;
}

function gitEvidenceWarnings(reasons: readonly GitEvidenceGateReason[]): string[] {
  const warnings: string[] = [];
  if (reasons.includes("baseline_head_mismatch")) warnings.push("CODEX_BASELINE_HEAD_MISMATCH");
  if (reasons.includes("out_of_scope_paths")) warnings.push("CODEX_SCOPE_OUT_OF_SCOPE_PATHS");
  if (reasons.includes("forbidden_paths")) warnings.push("CODEX_SCOPE_FORBIDDEN_PATHS");
  if (reasons.includes("claimed_but_not_observed") || reasons.includes("observed_but_unreported")) {
    warnings.push("CODEX_RESULT_CLAIM_MISMATCH");
  }
  if (reasons.includes("attribution_ambiguous_paths")) warnings.push("CODEX_PREEXISTING_PATH_ATTRIBUTION_AMBIGUOUS");
  if (reasons.includes("unattributed_paths")) warnings.push("CODEX_RESULT_CLAIM_MISMATCH");
  if (reasons.includes("git_unavailable")) warnings.push("CODEX_GIT_EVIDENCE_UNAVAILABLE");
  return warnings;
}

function verificationBlockedSummary(reason: string): string {
  return `Delegation v3 verification blocked: ${reason}.`;
}

function gitVerificationBlockedSummary(reasons: readonly GitEvidenceGateReason[]): string {
  return `Delegation v3 Git verification blocked: ${reasons.join(",")}.`;
}

function assertV3Run(run: DelegationRunRecord): asserts run is DelegationV3RunRecord {
  if (
    run.manifest.schema_version !== 3
    || run.repo_id !== run.manifest.repo_id
    || run.run_id !== run.manifest.run_id
  ) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Finalization requires a bound Delegation v3 run.", {
      diagnostics: { reason: "run_binding" }
    });
  }
}

function assertRunningStatus(
  run: DelegationV3RunRecord,
  status: AgentRunnerStatus | undefined
): asserts status is AgentRunnerStatus {
  if (
    status === undefined
    || status.status !== "running"
    || status.manifest_version !== 3
    || status.repo_id !== run.repo_id
    || status.run_id !== run.run_id
    || status.runner !== run.runner.requested_runner
    || status.review_requirement !== run.manifest.review_requirement
    || status.prompt_path !== run.prompt_path
    || status.result_json_path !== run.result_json_path
    || status.legacy_result_path !== undefined
  ) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Finalization requires the bound runner to be running.", {
      diagnostics: { reason: "finalization_requires_running" }
    });
  }
}

function emptyScopeEvidence(): ScopeEvidence {
  return {
    newly_observed_paths: [],
    pre_existing_paths: [],
    attributed_paths: [],
    dirty_baseline_attributed_paths: [],
    unattributed_paths: [],
    out_of_scope_paths: [],
    forbidden_paths: [],
    claimed_but_not_observed: [],
    observed_but_unreported: [],
    attribution_ambiguous_paths: []
  };
}
