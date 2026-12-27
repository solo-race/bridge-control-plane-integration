import type { CodexParsedResult, CodexReviewResult } from "../contracts/codex-task.contract.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";
import { isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import type { GitPathState, GitService } from "./git-service.js";
import type { CodexRunManifest } from "./codex-run-manifest.js";
import { effectiveForbiddenPatterns, isCodexRunArtifact, matchesAnyPattern } from "./codex-task-policy.js";
import { uniqueSorted } from "./unique.js";

type AcceptanceEntry = NonNullable<CodexParsedResult["acceptance_results"]>[number];
type AcceptanceEvidence = CodexReviewResult["acceptance_evidence"];
type ProductAcceptanceEvidence = CodexReviewResult["product_acceptance_evidence"];

export async function readReviewPathStates(
  git: GitService,
  manifest: CodexRunManifest | undefined,
  currentPaths: readonly string[],
  claimedPaths: readonly string[]
): Promise<GitPathState[] | undefined> {
  if (manifest?.schema_version !== 3) return undefined;
  // Compare every dirty baseline path, including files that are now clean.
  if (manifest.result_mode || manifest.task.runner.requested_runner === "pi_rpc") {
    return git.pathStates(manifest.baseline.initial_changed_paths, true);
  }
  if (!manifest.baseline.initial_path_states) return undefined;
  const current = new Set(currentPaths);
  return git.pathStates(claimedPaths.filter((path) => current.has(path)));
}

export function indexedBaselineDrift(manifest: DelegationRunManifestV3, currentPathStates: readonly GitPathState[]): string[] {
  // These manifests require a complete indexed baseline.
  const baselineStates = new Map(manifest.baseline.initial_path_states!.map((state) => [state.path, state]));
  const currentStates = new Map(currentPathStates.map((state) => [state.path, state]));
  const paths = initialReviewPaths(manifest, manifest.run_id);
  return paths.filter((path) => stateChanged(baselineStates.get(path), currentStates.get(path)));
}

export function emptyScopeEvidence(): CodexReviewResult["scope_evidence"] {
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

export function correlateCodexReviewPaths(input: {
  runId: string;
  manifest?: CodexRunManifest;
  currentPaths: readonly string[];
  committedPaths?: readonly string[];
  claimedPaths: readonly string[];
  currentPathStates?: readonly GitPathState[];
  reviewingCompletedReceipt?: boolean;
}): CodexReviewResult["scope_evidence"] {
  // Run artifacts are expected on disk, but must never be hidden in commits.
  const committed = new Set(input.committedPaths);
  const currentPaths = uniqueSorted(input.currentPaths.filter((path) => committed.has(path) || !isReviewOperationalArtifact(path, input.runId)));
  const claimedPaths = uniqueSorted(input.claimedPaths.filter((path) => !isReviewOperationalArtifact(path, input.runId)));
  const initialPaths = initialReviewPaths(input.manifest, input.runId);
  const initialSet = new Set(initialPaths);
  const claimedSet = new Set(claimedPaths);
  const preExisting = currentPaths.filter((path) => initialSet.has(path));
  const observedAfterBaseline = currentPaths.filter((path) => !initialSet.has(path));
  const allowed = input.manifest?.schema_version === 3
    ? input.manifest.authorization.effective_scope
    : input.manifest?.allowed_paths ?? [];
  const forbidden = input.manifest?.schema_version === 3
    ? input.manifest.authorization.effective_forbidden_paths
    : effectiveForbiddenPatterns(input.manifest?.schema_version === 2
      ? input.manifest.caller_forbidden_paths
      : (input.manifest?.forbidden_paths ?? []));

  if (input.manifest?.schema_version === 3 && (input.manifest.result_mode || input.manifest.task.runner.requested_runner === "pi_rpc")) {
    if (input.currentPathStates === undefined) throw new Error("Indexed review requires current Git path states.");
    const dirtyBaselineChanges = indexedBaselineDrift(input.manifest, input.currentPathStates);
    const allChanges = uniqueSorted([...observedAfterBaseline, ...dirtyBaselineChanges]);
    const attributed = allChanges.filter((path) => claimedSet.has(path));
    // Only a verified runner receipt has an exhaustive terminal path set.
    // Finalization and child creation must still check the entire worktree.
    const reviewPaths = input.reviewingCompletedReceipt ? attributed : allChanges;
    const observed = committed.size ? uniqueSorted([...reviewPaths, ...committed]) : reviewPaths;
    const observedSet = new Set(observed);
    const dirtySet = new Set(dirtyBaselineChanges);
    return {
      newly_observed_paths: observed,
      pre_existing_paths: initialPaths.filter((path) => !observedSet.has(path)),
      attributed_paths: attributed,
      dirty_baseline_attributed_paths: dirtyBaselineChanges.filter((path) => claimedSet.has(path)),
      unattributed_paths: allChanges.filter((path) => !observedSet.has(path)),
      out_of_scope_paths: allowed.length === 0 ? [] : observed.filter((path) => !matchesAnyPattern(path, allowed)),
      forbidden_paths: observed.filter((path) => matchesAnyPattern(path, forbidden)),
      claimed_but_not_observed: claimedPaths.filter((path) => !observedSet.has(path)),
      observed_but_unreported: observed.filter((path) => !claimedSet.has(path)),
      attribution_ambiguous_paths: preExisting.filter((path) =>
        committed.has(path) && claimedSet.has(path) && !dirtySet.has(path))
    };
  }
  const currentSet = new Set(currentPaths);
  const baselineStates = input.manifest?.schema_version === 3 && input.manifest.baseline.initial_path_states
    ? new Map(input.manifest.baseline.initial_path_states.map((state) => [state.path, state]))
    : undefined;
  const currentStates = input.currentPathStates
    ? new Map(input.currentPathStates.map((state) => [state.path, state]))
    : undefined;
  const dirtyBaselineAttributed = baselineStates && currentStates
    ? preExisting.filter((path) => claimedSet.has(path) && stateChanged(baselineStates.get(path), currentStates.get(path)))
    : [];
  const dirtySet = new Set(dirtyBaselineAttributed);
  const ambiguous = preExisting.filter((path) => claimedSet.has(path) && !dirtySet.has(path));
  const newlyAttributed = observedAfterBaseline.filter((path) => claimedSet.has(path));
  const attributed = uniqueSorted([...newlyAttributed, ...dirtyBaselineAttributed]);
  const modernAttribution = Boolean(baselineStates && currentStates);
  const effectiveAttributed = modernAttribution ? attributed : observedAfterBaseline;
  const checkedPaths = committed.size ? uniqueSorted([...effectiveAttributed, ...committed]) : effectiveAttributed;

  return {
    newly_observed_paths: effectiveAttributed,
    pre_existing_paths: preExisting,
    attributed_paths: effectiveAttributed,
    dirty_baseline_attributed_paths: dirtyBaselineAttributed,
    unattributed_paths: modernAttribution
      ? observedAfterBaseline.filter((path) => !committed.has(path) && !claimedSet.has(path))
      : [],
    out_of_scope_paths: allowed.length === 0 ? [] : checkedPaths.filter((path) => !matchesAnyPattern(path, allowed)),
    forbidden_paths: checkedPaths.filter((path) => matchesAnyPattern(path, forbidden)),
    claimed_but_not_observed: claimedPaths.filter((path) => !currentSet.has(path)),
    observed_but_unreported: checkedPaths.filter((path) => !claimedSet.has(path)),
    attribution_ambiguous_paths: ambiguous
  };
}

function initialReviewPaths(manifest: CodexRunManifest | undefined, runId: string): string[] {
  return manifest?.schema_version === 2 || manifest?.schema_version === 3
    ? uniqueSorted(manifest.baseline.initial_changed_paths.filter((path) => !isReviewOperationalArtifact(path, runId)))
    : [];
}

export function correlateReviewAcceptance(manifest: CodexRunManifest | undefined, result: CodexParsedResult) {
  if (manifest?.schema_version !== 3) {
    const ids = manifest?.schema_version === 2 ? manifest.acceptance_criteria.map(({ id }) => id) : undefined;
    const acceptanceEvidence = correlateAcceptance(ids, result.acceptance_results);
    return {
      acceptanceEvidence,
      technicalAcceptanceEvidence: acceptanceEvidence,
      productAcceptanceEvidence: productEvidence(correlateAcceptance())
    };
  }

  const technical = manifest.task.technical_acceptance_criteria.map(({ id }) => id);
  const product = "product_alignment" in manifest.task
    ? manifest.task.product_alignment.product_acceptance_criteria.map(({ id }) => id)
    : undefined;
  // A runner-observed task without criteria has no acceptance binding.
  const bound = (ids: string[] | undefined) => manifest.result_mode && !ids?.length ? undefined : ids;
  return {
    acceptanceEvidence: correlateAcceptance(bound([...(product ?? []), ...technical]), result.acceptance_results),
    technicalAcceptanceEvidence: correlateAcceptance(bound(technical), result.technical_acceptance_results),
    productAcceptanceEvidence: productEvidence(correlateAcceptance(bound(product), result.product_acceptance_results))
  };
}

function productEvidence({ all_passed, ...evidence }: AcceptanceEvidence): ProductAcceptanceEvidence {
  return { ...evidence, agent_all_passed: all_passed };
}

function correlateAcceptance(
  expectedIds?: readonly string[],
  entries?: readonly AcceptanceEntry[]
): AcceptanceEvidence {
  if (!expectedIds || !entries) {
    const complete = expectedIds?.length === 0;
    return {
      binding_available: expectedIds !== undefined,
      expected_ids: [...(expectedIds ?? [])],
      reported_ids: [],
      passed_ids: [],
      failed_ids: [],
      unverified_ids: [],
      unknown_ids: [],
      duplicate_ids: [],
      missing_ids: [...(expectedIds ?? [])],
      complete,
      all_passed: complete
    };
  }
  const reportedIds = entries.map(({ id }) => id);
  const expected = new Set(expectedIds);
  const counts = new Map<string, number>();
  for (const id of reportedIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const passedIds = uniqueSorted(entries.filter(({ status }) => status === "passed").map(({ id }) => id));
  const failedIds = uniqueSorted(entries.filter(({ status }) => status === "failed").map(({ id }) => id));
  const unverifiedIds = uniqueSorted(entries.filter(({ status }) => status === "unverified").map(({ id }) => id));
  const unknownIds = uniqueSorted(reportedIds.filter((id) => !expected.has(id)));
  const duplicateIds = uniqueSorted([...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id));
  const missingIds = uniqueSorted(expectedIds.filter((id) => !counts.has(id)));
  const complete = unknownIds.length === 0 && duplicateIds.length === 0 && missingIds.length === 0;
  const allPassed = complete && entries.every(({ status }) => status === "passed");
  return {
    binding_available: true,
    expected_ids: [...expectedIds],
    reported_ids: reportedIds,
    passed_ids: passedIds,
    failed_ids: failedIds,
    unverified_ids: unverifiedIds,
    unknown_ids: unknownIds,
    duplicate_ids: duplicateIds,
    missing_ids: missingIds,
    complete,
    all_passed: allPassed
  };
}

function stateChanged(baseline: GitPathState | undefined, current: GitPathState | undefined): boolean {
  if (!baseline || !current) return false;
  return baseline.exists !== current.exists
    || baseline.kind !== current.kind
    || baseline.content_sha256 !== current.content_sha256
    || baseline.index_sha256 !== current.index_sha256
    || baseline.executable !== current.executable;
}

export function isReviewOperationalArtifact(path: string, runId: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized.startsWith(".chatgpt/")) return false;
  if (isDelegationControlArtifact(normalized)
    || normalized === ".chatgpt/operations/last-write.json"
    || normalized === ".chatgpt/operations/ledger.jsonl"
    || /^\.chatgpt\/validation\/(latest\.json|validation-[^/]+\/result\.json)$/.test(normalized)) return true;

  // Sibling and parent runs may have generated receipts in the same worktree.
  const run = /^\.chatgpt\/codex-runs\/([^/]+)\/(.+)$/.exec(normalized);
  if (!run || (run[1] !== runId && !AgentRunnerRunIdSchema.safeParse(run[1]).success)) return false;
  return isCodexRunArtifact(normalized, run[1]!)
    || run[2] === "runner.status.json"
    || run[2] === "runner.events.jsonl"
    || /^interactions\/turn-\d{4}\.question\.json$/.test(run[2]!);
}
