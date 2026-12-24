import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import type { GitService } from "./git-service.js";

// Manual runs have no runner receipt. For queued work, only the HEAD captured
// at finalization can extend the baseline; a later commit is not run evidence.
export async function readDelegationCommitPaths(
  root: string,
  git: GitService,
  manifest: DelegationRunManifestV3,
  head: string
): Promise<string[] | undefined> {
  const base = manifest.baseline.head_sha;
  if (manifest.task.runner.mode === "queued") {
    const status = await new DelegationRunStore(root).readStatus(manifest.run_id);
    if (head === base) return status?.head_after && status.head_after !== head ? undefined : [];
    if (
      !status || !status.result_found
      || (status.status !== "completed" && status.status !== "failed")
      || status.repo_id !== manifest.repo_id || status.run_id !== manifest.run_id
      || status.runner !== manifest.task.runner.requested_runner
      || status.manifest_version !== 3 || status.review_requirement !== manifest.review_requirement
      || status.prompt_path !== manifest.prompt_path || status.result_json_path !== manifest.result_json_path
      || status.head_before !== base || status.head_after !== head
    ) return undefined;
  }
  return git.committedPathsSince(base, head);
}
