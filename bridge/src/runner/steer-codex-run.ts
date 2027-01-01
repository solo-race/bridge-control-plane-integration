import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";
import type { CodexSteerReceipt } from "../contracts/codex-steer.contract.js";
import { CancelIntentStore } from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, runPaths } from "../delegation/run-store.js";
import { serviceEvent } from "../runtime/telemetry.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { RootRegistry } from "../services/root-registry.js";
import { hasSecretValue } from "../policies/secret-patterns.js";
import { WritePolicy } from "../services/write-policy.js";
import { assertDelegationAuthorization } from "../services/codex-task-policy.js";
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
  { repo_id: repoId, run_id: runId, message }: { repo_id: string; run_id: string; message: string }
): Promise<CodexSteerReceipt> {
  const repo = registry.get(repoId);
  new WritePolicy(repo.writes).assertAllowed({
    path: runPaths(runId).prompt_path, bytes: Buffer.byteLength(message, "utf8"), action: "write"
  });
  if (hasSecretValue(message)) {
    throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", "Secret content blocked in the steering message.");
  }
  const runner = registry.delegationRunner;
  if (!runner?.enabled || !runner.repos.includes(repoId)) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "This repository is not enabled for steering through a configured Delegation runner.");
  }
  const controlPlane = runner.control_plane;
  if (!controlPlane || !isAbsoluteHostPath(controlPlane.executable)) {
    throw new RepoReaderError("RUNNER_CONFIG_INVALID", "Steering requires an absolute delegation_runner.control_plane.executable.",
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
    throw rejected("Only queued Delegation v3 Codex or Pi runs support steering.");
  }
  const pi = requestedRunner === "pi_rpc";
  const backend = pi ? "Pi" : "Codex";

  const [status, state, stopping] = await Promise.all([
    runs.readStatus(runId),
    new ControlPlaneStateStore(repo.root).read(repoId, runId),
    new CancelIntentStore(repo.root).read(repoId, runId)
  ]);
  if (status && statusBindingMismatch({ repoId, runId }, run, status)) {
    throw rejected(`Runner status does not match the selected ${backend} run.`);
  }
  if (stopping || (status?.status !== "running" && status?.status !== "awaiting_input")) {
    throw rejected(`The ${backend} run is not active: it has not started, is stopping, or has already ended.`);
  }
  if (!state?.operation_id || !state.project_id) {
    throw rejected(`The ${backend} run does not have a bound Control Plane operation yet.`);
  }
  if (!matchesSubmissionMode(run, state)) {
    throw rejected(`Control Plane operation binding does not match the selected ${backend} run.`);
  }
  await assertDelegationAuthorization(repo.root, run.manifest, repo.writes, repo.operations);

  // Same-environment deployments need no private binding.
  const routing = await readSteeringRuntime(registry, repoId, state.operation_id);
  if (!routing && status.warnings.includes(STEERING_WRITE_FAILED)) {
    throw rejected("The runner could not save its Plane steering binding. No steer was sent.");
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
    const operation = await adapter.getStatus(state.operation_id).catch((error: unknown) => {
      if (error instanceof RepoReaderError && error.code === "RUNNER_CONTROL_PLANE_NOT_FOUND") {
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
    const { threadId, turnId } = operation;
    const active = pi
      ? operation.status === "running" && operation.runnerState?.promptDisposition === "started"
      : ACTIVE_TURN_STATUSES.has(operation.status);
    if (!threadId || !turnId || !active) {
      throw rejected(`The bound ${backend} turn has not started or is no longer active.`);
    }
    const target = { repo_id: repoId, run_id: runId, operation_id: state.operation_id, runner: requestedRunner };
    serviceEvent("steer_send", target);
    try {
      const receipt = await adapter.steerTurn({ ...operation, projectId: state.project_id, threadId, turnId }, message);
      serviceEvent("steer_receipt", {
        ...target, steer_operation_id: receipt.operationId, delivery: receipt.delivery, status: receipt.status
      });
      return receipt;
    } catch (error) {
      serviceEvent("steer_failed", target, error);
      throw error;
    }
  } finally {
    await adapter.close();
  }
}

function rejected(message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_STEER_REJECTED", message);
}
