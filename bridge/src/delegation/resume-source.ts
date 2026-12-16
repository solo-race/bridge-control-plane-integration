import { TERMINAL_RUNNER_STATUSES, type AgentRunnerName } from "./artifact-contracts.js";
import { ControlPlaneStateStore } from "./control-plane-state-store.js";
import { DelegationRunStore } from "./run-store.js";
import { RepoReaderError } from "../runtime/errors.js";

/** Resolve the binding of a terminal local run. The runner verifies the
 * actual operation's status and thread with the control plane. */
export async function readResumeSourceBinding(
  root: string, repoId: string, runId: string, sourceRunId: string, runner: AgentRunnerName | undefined
) {
  if (sourceRunId === runId || (runner !== "codex_app_server" && runner !== "pi_rpc")) throw invalidSource();
  const store = new DelegationRunStore(root);
  const source = await store.readRun(sourceRunId);
  const status = await store.readStatus(sourceRunId);
  const state = await new ControlPlaneStateStore(root).read(repoId, sourceRunId);
  if (source.repo_id !== repoId || source.manifest.schema_version !== 3
    || source.runner.mode !== "queued" || source.runner.requested_runner !== runner
    || status === undefined || !TERMINAL_RUNNER_STATUSES.has(status.status)
    || status.repo_id !== repoId || status.run_id !== sourceRunId || status.runner !== runner
    || status.manifest_version !== 3 || status.review_requirement !== source.manifest.review_requirement
    || status.prompt_path !== source.prompt_path || status.result_json_path !== source.result_json_path
    || state === undefined || state.provider !== runner || state.operation_id === null || state.project_id === null
    || state.resume_from_run_id !== source.runner.resume_from_run_id) {
    throw invalidSource();
  }
  return state;
}

function invalidSource(): RepoReaderError {
  return new RepoReaderError("RUNNER_POLICY_BLOCKED",
    "Session continuation requires a terminal run in the same repository with the same runner and a durable operation binding.",
    { diagnostics: { reason: "invalid_resume_source" } });
}
