import type { CodexCancelInput, CodexCancelReceipt } from "../contracts/codex-cancel.contract.js";
import { TERMINAL_RUNNER_STATUSES } from "../delegation/artifact-contracts.js";
import { CancellationAlreadyTerminal, CancelIntentStore, cancelIntentPath } from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { RunnerLockStore } from "../delegation/runner-lock-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { RootRegistry } from "../services/root-registry.js";
import { WritePolicy } from "../services/write-policy.js";
import { matchesSubmissionMode, statusBindingMismatch } from "./delegation-binding.js";

/** Bridge and the unified CLI require a current grant, even if Plane is offline. */
export function cancellationPolicy(registry: RootRegistry, repoId: string): WritePolicy {
  const repo = registry.get(repoId);
  const runner = registry.delegationRunner;
  if (!runner?.enabled || !runner.repos.includes(repoId)) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "This repository is not enabled for the Delegation runner.");
  }
  return new WritePolicy(repo.writes);
}

export async function cancelCodexRun(registry: RootRegistry, args: CodexCancelInput): Promise<CodexCancelReceipt> {
  const policy = cancellationPolicy(registry, args.repo_id);
  policy.assertAllowed({ path: cancelIntentPath(args.run_id), bytes: 0, action: "write" });
  return requestLocalCancellation(registry.get(args.repo_id).root, args, policy);
}

/**
 * The standalone operator CLI also uses this local primitive. It never takes a
 * lease, mutates lifecycle status or contacts Plane. Only the lease holder
 * delivers an interrupt and reconciles it against the observed operation.
 */
export async function requestLocalCancellation(
  root: string,
  { repo_id: repoId, run_id: runId }: CodexCancelInput,
  policy?: WritePolicy
): Promise<CodexCancelReceipt> {
  const runs = new DelegationRunStore(root);
  const run = await runs.readRun(runId);
  const status = await runs.readStatus(runId);
  if (policy && (run.manifest.schema_version !== 3 || run.runner.mode !== "queued"
    || (run.runner.requested_runner !== "codex_app_server" && run.runner.requested_runner !== "pi_rpc"))) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Only queued Delegation v3 Codex or Pi runs support cancellation.");
  }
  if (run.repo_id !== repoId || (status && (status.repo_id !== repoId || status.run_id !== runId
    || (policy && statusBindingMismatch({ repoId, runId }, run, status))))) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "The run does not match the selected repository and run ID.");
  }

  const locks = new RunnerLockStore(root);
  const lock = await locks.read(repoId, runId);
  const receipt = {
    repo_id: repoId, run_id: runId, status: status?.status ?? null,
    lease: !lock ? "none" : locks.isStale(lock) ? "stale" : "live"
  } as const;
  // The unified CLI and Bridge have checked the current queue grant. A
  // pre-claim intent lets the lease holder close the run before submission.
  // Keep the standalone, unscoped CLI's historical no-op for pending jobs.
  if (!policy && (!status || status.status === "pending")) return { ...receipt, cancel_state: "not_submitted" };
  if (status && TERMINAL_RUNNER_STATUSES.has(status.status)) return { ...receipt, cancel_state: "already_terminal" };

  const binding = await new ControlPlaneStateStore(root).read(repoId, runId);
  if (binding && !matchesSubmissionMode(run, binding)) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Control Plane operation binding does not match the selected run.");
  }
  try {
    const record = await new CancelIntentStore(root).requestCancel({
      repoId, runId, reason: "cancel_requested", operationId: binding?.operation_id
    }, (path, bytes) => policy?.assertAllowed({ path, bytes, action: "write" }));
    return { ...receipt, cancel_state: record.state, reason: record.reason, requested_at: record.requested_at };
  } catch (error) {
    if (!(error instanceof CancellationAlreadyTerminal)) throw error;
    return { ...receipt, status: error.status, cancel_state: "already_terminal" };
  }
}
