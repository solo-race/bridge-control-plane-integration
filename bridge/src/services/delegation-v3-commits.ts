import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { TERMINAL_RUNNER_STATUSES } from "../delegation/artifact-contracts.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { statusBindingMismatch } from "../runner/delegation-binding.js";
import type { GitService } from "./git-service.js";

// Manual runs have no runner receipt. For queued work, only the HEAD captured
// at finalization can extend the baseline; a later commit is not run evidence.
export async function readDelegationHeadEvidence(
  root: string,
  git: GitService,
  manifest: DelegationRunManifestV3,
  head: string
): Promise<{ committedPaths: string[]; terminal: boolean } | undefined> {
  const { repo_id: repoId, run_id: runId, task: { runner }, baseline: { head_sha: base } } = manifest;
  const status = runner.mode === "queued" ? await new DelegationRunStore(root).readStatus(runId) : undefined;
  if (status) {
    if (statusBindingMismatch({ repoId, runId }, { manifest }, status)) return undefined;
    if (head === base && status.head_after && status.head_after !== head) return undefined;
  }
  if (runner.mode === "queued" && head !== base && (
    !status?.result_found || (status.status !== "completed" && status.status !== "failed")
    || status.head_before !== base || status.head_after !== head
  )) return undefined;
  const committedPaths = await git.committedPathsSince(base, head);
  return committedPaths && { committedPaths, terminal: !!status && TERMINAL_RUNNER_STATUSES.has(status.status) };
}
