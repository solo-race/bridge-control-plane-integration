import { ControlPlaneStateStore } from "./control-plane-state-store.js";
import { DelegationRunStore } from "./run-store.js";
import { RepoReaderError } from "../runtime/errors.js";

/** Only a completed, identity-bound Codex run in the same approved root can
 * supply conversation context. This is not delegation lineage or permission. */
export async function readCompletedResumeSource(root: string, repoId: string, runId: string, sourceRunId: string) {
  if (sourceRunId === runId) throw invalidSource();
  const store = new DelegationRunStore(root);
  const source = await store.readRun(sourceRunId);
  const status = await store.readStatus(sourceRunId);
  const state = await new ControlPlaneStateStore(root).read(repoId, sourceRunId);
  if (source.repo_id !== repoId || source.manifest.schema_version !== 3
    || source.runner.mode !== "queued" || source.runner.requested_runner !== "codex_app_server"
    || status === undefined || !["completed", "committed"].includes(status.status)
    || status.repo_id !== repoId || status.run_id !== sourceRunId || status.runner !== "codex_app_server"
    || status.manifest_version !== 3 || status.review_requirement !== source.manifest.review_requirement
    || status.prompt_path !== source.prompt_path || status.result_json_path !== source.result_json_path
    || state === undefined || state.operation_id === null || state.project_id === null
    || state.last_external_status !== "completed"
    || state.resume_from_run_id !== source.runner.resume_from_run_id) {
    throw invalidSource();
  }
  return state;
}

function invalidSource(): RepoReaderError {
  return new RepoReaderError("RUNNER_POLICY_BLOCKED",
    "Session continuation requires a completed same-repository Codex app-server run with a durable completed operation.",
    { diagnostics: { reason: "invalid_resume_source" } });
}
