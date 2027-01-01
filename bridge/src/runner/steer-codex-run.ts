import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";
import type { AgentOperationInput, AgentOperationResult } from "../contracts/agent-operation.contract.js";
import type { CodexSteerInput, CodexSteerReceipt } from "../contracts/codex-steer.contract.js";
import { CancelIntentStore } from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, runPaths } from "../delegation/run-store.js";
import { serviceEvent } from "../runtime/telemetry.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { RootRegistry } from "../services/root-registry.js";
import { hasSecretValue } from "../policies/secret-patterns.js";
import { WritePolicy } from "../services/write-policy.js";
import { assertDelegationAuthorization } from "../services/codex-task-policy.js";
import type { ControlPlaneOperation } from "./control-plane-contracts.js";
import { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import { planeRouting, readSteeringRuntime, STEERING_WRITE_FAILED } from "./steering-runtime.js";
import { matchesPlaneCwd } from "./control-plane-cwd.js";
import { matchesBoundOperation, matchesSubmissionMode, statusBindingMismatch } from "./delegation-binding.js";

// Plane's active turn states; an operation may be enqueued without starting a turn.
const ACTIVE_TURN_STATUSES = new Set([
  "accepted", "started", "running", "first_message_received", "waiting_for_approval", "waiting_for_user_input"
]);

export async function steerCodexRun(
  registry: RootRegistry,
  { repo_id: repoId, run_id: runId, message }: CodexSteerInput
): Promise<CodexSteerReceipt> {
  const repo = registry.get(repoId);
  new WritePolicy(repo.writes).assertAllowed({
    path: runPaths(runId).prompt_path, bytes: Buffer.byteLength(message, "utf8"), action: "write"
  });
  if (hasSecretValue(message)) {
    throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", "Secret content blocked in the steering message.");
  }
  return withBoundOperation(registry, repoId, runId, undefined, async (adapter, operation) => {
    const { threadId, turnId, runner: requestedRunner } = operation;
    const pi = requestedRunner === "pi_rpc";
    const active = pi
      ? operation.status === "running" && operation.runnerState?.promptDisposition === "started"
      : ACTIVE_TURN_STATUSES.has(operation.status);
    if (!threadId || !turnId || !active) {
      throw new RepoReaderError("RUNNER_STEER_REJECTED", `The bound ${pi ? "Pi" : "Codex"} turn has not started or is no longer active.`);
    }
    const target = { repo_id: repoId, run_id: runId, operation_id: operation.operationId, runner: requestedRunner };
    serviceEvent("steer_send", target);
    try {
      const receipt = await adapter.steerTurn({ ...operation, threadId, turnId }, message);
      serviceEvent("steer_receipt", {
        ...target, steer_operation_id: receipt.operationId, delivery: receipt.delivery, status: receipt.status
      });
      return receipt;
    } catch (error) {
      serviceEvent("steer_failed", target, error);
      throw error;
    }
  });
}

export async function readAgentOperation(
  registry: RootRegistry, { repo_id, run_id, operation_id }: AgentOperationInput
): Promise<AgentOperationResult> {
  return withBoundOperation(registry, repo_id, run_id, operation_id, (_, operation) => ({
    ok: true as const,
    repo_id,
    run_id,
    operation_id: operation.operationId,
    status: operation.status,
    reconciliationState: operation.reconciliationState,
    interruptState: operation.interruptState,
    runtimePolicy: operation.runtimePolicy,
    controls: operation.controls!
  }));
}

// Always query the recorded parent. The user-supplied ID can only filter
// controls of that operation; it can never select a different Plane target.
async function withBoundOperation<T>(
  registry: RootRegistry, repoId: string, runId: string, queryId: string | undefined,
  use: (adapter: CodexControlPlaneAdapter, operation: ControlPlaneOperation & { projectId: string }) => T | Promise<T>
): Promise<T> {
  const steering = queryId === undefined;
  const rejected = (message: string) => new RepoReaderError(steering ? "RUNNER_STEER_REJECTED" : "RUNNER_CONTROL_PLANE_INVALID_REQUEST", message);
  const repo = registry.get(repoId);
  const runner = registry.delegationRunner;
  if (!runner?.enabled || !runner.repos.includes(repoId)) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "This repository is not enabled for operation access through a configured Delegation runner.");
  }
  const controlPlane = runner.control_plane;
  if (!controlPlane || !isAbsoluteHostPath(controlPlane.executable)) {
    throw new RepoReaderError("RUNNER_CONFIG_INVALID", "Operation access requires an absolute delegation_runner.control_plane.executable.",
      { diagnostics: { field: "control_plane.executable", reason: controlPlane ? "not_absolute" : "missing_control_plane" } });
  }

  const runs = new DelegationRunStore(repo.root);
  const run = await runs.readRun(runId);
  if (run.repo_id !== repoId) {
    throw rejected("Delegation run does not belong to the selected repository.");
  }
  const requestedRunner = run.runner.requested_runner;
  if (run.manifest.schema_version !== 3 || run.runner.mode !== "queued"
    || (requestedRunner !== "codex_app_server" && requestedRunner !== "pi_rpc")) {
    throw rejected("Only queued Delegation v3 Codex or Pi runs support this operation.");
  }
  const backend = requestedRunner === "pi_rpc" ? "Pi" : "Codex";

  const [status, state, stopping] = await Promise.all([
    runs.readStatus(runId),
    new ControlPlaneStateStore(repo.root).read(repoId, runId),
    steering ? new CancelIntentStore(repo.root).read(repoId, runId) : undefined
  ]);
  if (!status || statusBindingMismatch({ repoId, runId }, run, status)) {
    throw rejected(`Runner status does not match the selected ${backend} run.`);
  }
  if (steering && (stopping || (status.status !== "running" && status.status !== "awaiting_input"))) {
    throw rejected(`The ${backend} run is not active: it has not started, is stopping, or has already ended.`);
  }
  if (!state?.operation_id || !state.project_id) {
    throw rejected(`The ${backend} run does not have a bound Control Plane operation yet.`);
  }
  if (!matchesSubmissionMode(run, state)) {
    throw rejected(`Control Plane operation binding does not match the selected ${backend} run.`);
  }
  if (steering) await assertDelegationAuthorization(repo.root, run.manifest, repo.writes, repo.operations);

  // Same-environment deployments need no private binding.
  const routing = await readSteeringRuntime(registry, repoId, state.operation_id);
  if (!routing && status.warnings.includes(STEERING_WRITE_FAILED)) {
    throw rejected("The runner could not save its Plane routing binding. No request was sent.");
  }
  const adapter = new CodexControlPlaneAdapter({
    executablePath: controlPlane.executable,
    callTimeoutMs: controlPlane.call_timeout_ms,
    runner: requestedRunner,
    routing: routing ?? planeRouting(registry.configPath),
    repository: { repoId, root: repo.root }
  });
  try {
    await adapter.connect();
    const controls = queryId === undefined ? undefined : {
      steerOperationId: queryId === state.operation_id ? undefined : queryId
    };
    const operation = await adapter.getStatus(state.operation_id, controls).catch((error: unknown) => {
      if (steering && error instanceof RepoReaderError && error.code === "RUNNER_CONTROL_PLANE_NOT_FOUND") {
        throw new RepoReaderError(error.code,
          "codex_get_operation_status could not find the bound operation. No steer was sent. Check that Bridge and the runner use the same Plane database and config.",
          { diagnostics: error.diagnostics });
      }
      throw error;
    });
    if (!matchesBoundOperation(operation, {
      operationId: state.operation_id,
      clientRequestId: state.client_request_id,
      projectId: state.project_id,
      operationType: state.operation_type,
      resumeThreadId: state.resume_thread_id
    })
      || !matchesPlaneCwd(operation.cwd, repo.root)
      || (state.projection && (operation.threadId !== state.projection.thread_id || operation.turnId !== state.projection.turn_id))) {
      throw rejected(`Control Plane operation or turn identity does not match the selected ${backend} run.`);
    }
    return await use(adapter, { ...operation, projectId: state.project_id });
  } finally {
    await adapter.close();
  }
}
