import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { statusBindingMismatch } from "../runner/delegation-binding.js";
import { sha256Text } from "./codex-task-policy.js";

// A model-written file, even valid V3 JSON, is never evidence of execution.
export async function readObservedTerminal(root: string, manifest: DelegationRunManifestV3) {
  const status = await new DelegationRunStore(root).readStatus(manifest.run_id).catch(() => undefined);
  if (!status?.execution || !TERMINAL_RUNNER_STATUSES.has(status.status)
    || (status.status === "completed" && status.execution.outcome !== "completed")
    || statusBindingMismatch({ repoId: manifest.repo_id, runId: manifest.run_id }, { manifest }, status)) return undefined;
  return status;
}

export function receiptMatches(status: AgentRunnerStatus | undefined, text: string): boolean {
  return !!status?.result_found && TERMINAL_RUNNER_STATUSES.has(status.status)
    && status.execution?.result_sha256 === sha256Text(text);
}
