import type { AgentRunnerControlPlaneState, AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import type { DelegationRunRecord } from "../delegation/run-store.js";
import type { ControlPlaneOperation, ControlPlaneRunner } from "./control-plane-contracts.js";

// Callers have already selected an eligible queued manifest.
export function runnerFor(run: DelegationRunRecord): ControlPlaneRunner {
  return run.runner.requested_runner === "pi_rpc" ? "pi_rpc" : "codex_app_server";
}

export function statusBindingMismatch(
  { repoId, runId }: { repoId: string; runId: string },
  run: DelegationRunRecord,
  status: AgentRunnerStatus
): "status_identity_mismatch" | "status_binding_mismatch" | undefined {
  if (status.repo_id !== repoId || status.run_id !== runId || status.runner !== runnerFor(run)) {
    return "status_identity_mismatch";
  }
  if (run.manifest.schema_version !== 3 || status.manifest_version !== 3
    || status.review_requirement !== run.manifest.review_requirement
    || status.prompt_path !== run.prompt_path || status.result_json_path !== run.result_json_path
    || status.legacy_result_path !== undefined) {
    return "status_binding_mismatch";
  }
  return undefined;
}

export function matchesSubmissionMode(run: DelegationRunRecord, state: AgentRunnerControlPlaneState): boolean {
  const source = run.runner.resume_from_run_id;
  return state.provider === runnerFor(run)
    && state.resume_from_run_id === source
    && state.operation_type === (source === undefined ? "start_chat" : "send_message");
}

export type OperationBinding = {
  operationId: string;
  clientRequestId: string;
  projectId: string;
  operationType: AgentRunnerControlPlaneState["operation_type"];
  resumeThreadId?: string;
};

export function matchesBoundOperation(operation: ControlPlaneOperation, binding: OperationBinding): boolean {
  return operation.operationId === binding.operationId
    && operation.clientRequestId === binding.clientRequestId
    && operation.operationType === binding.operationType
    && operation.projectId === binding.projectId
    && (binding.resumeThreadId === undefined || operation.threadId === binding.resumeThreadId);
}
