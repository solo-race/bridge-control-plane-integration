import { createHash } from "node:crypto";
import { CancelIntentStore } from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, runPaths } from "../delegation/run-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { RootRegistry } from "../services/root-registry.js";
import { SecretScanner } from "../services/secret-scanner.js";
import { WritePolicy } from "../services/write-policy.js";
import { CodexControlPlaneAdapter, type ControlPlaneSteerReceipt } from "./codex-control-plane-adapter.js";

// Plane's active turn states; an operation may be enqueued without starting a turn.
const ACTIVE_TURN_STATUSES = new Set([
  "accepted", "started", "running", "first_message_received", "waiting_for_approval", "waiting_for_user_input"
]);

export async function steerCodexRun(
  registry: RootRegistry,
  { repo_id: repoId, run_id: runId, message }: { repo_id: string; run_id: string; message: string }
): Promise<ControlPlaneSteerReceipt> {
  const repo = registry.get(repoId);
  new WritePolicy(repo.writes).assertAllowed({
    path: runPaths(runId).prompt_path, bytes: Buffer.byteLength(message, "utf8"), action: "write"
  });
  if (new SecretScanner().hasSecretValue(message)) {
    throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", "Secret content blocked in the steering message.");
  }
  const runner = registry.delegationRunner;
  if (!runner?.enabled || !runner.repos.includes(repoId) || !runner.control_plane) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "This repository is not enabled for steering through a configured Delegation runner.");
  }

  const runs = new DelegationRunStore(repo.root);
  const run = await runs.readRun(runId);
  if (run.repo_id !== repoId) {
    throw rejected("Delegation run does not belong to the selected repository.");
  }
  if (run.manifest.schema_version !== 3 || run.runner.mode !== "queued" || run.runner.requested_runner !== "codex_app_server") {
    throw rejected("Only queued Delegation v3 Codex runs support steering; Pi and manual runs do not.");
  }

  const [status, state, stopping] = await Promise.all([
    runs.readStatus(runId),
    new ControlPlaneStateStore(repo.root).read(repoId, runId),
    new CancelIntentStore(repo.root).read(repoId, runId)
  ]);
  if (status && (status.repo_id !== repoId || status.run_id !== runId || status.runner !== "codex_app_server"
    || status.manifest_version !== 3 || status.review_requirement !== run.manifest.review_requirement
    || status.prompt_path !== run.prompt_path || status.result_json_path !== run.result_json_path)) {
    throw rejected("Runner status does not match the selected Codex run.");
  }
  if (stopping || (status?.status !== "running" && status?.status !== "awaiting_input")) {
    throw rejected("The Codex run is not active: it has not started, is stopping, or has already ended.");
  }
  if (!state?.operation_id || !state.project_id) {
    throw rejected("The Codex run does not have a bound Control Plane operation yet.");
  }
  const resumeSource = run.runner.resume_from_run_id;
  if (state.provider !== "codex_app_server" || state.resume_from_run_id !== resumeSource
    || state.operation_type !== (resumeSource ? "send_message" : "start_chat")) {
    throw rejected("Control Plane operation binding does not match the selected Codex run.");
  }

  const adapter = new CodexControlPlaneAdapter({
    executablePath: runner.control_plane.executable,
    callTimeoutMs: runner.control_plane.call_timeout_ms,
    runner: "codex_app_server",
    repository: { repoId, root: repo.root }
  });
  try {
    await adapter.connect();
    const operation = await adapter.getStatus(state.operation_id);
    if (operation.clientRequestId !== state.client_request_id || operation.projectId !== state.project_id
      || operation.operationType !== state.operation_type
      || !matchesPlaneCwd(operation.cwd, repo.root)
      || (state.resume_thread_id !== undefined && operation.threadId !== state.resume_thread_id)
      || (state.projection && (operation.threadId !== state.projection.thread_id || operation.turnId !== state.projection.turn_id))) {
      throw rejected("Control Plane operation or turn identity does not match the selected Codex run.");
    }
    const { threadId, turnId } = operation;
    if (!threadId || !turnId || !ACTIVE_TURN_STATUSES.has(operation.status)) {
      throw rejected("The bound Codex turn has not started or is no longer active.");
    }
    return await adapter.steerTurn({ ...operation, projectId: state.project_id, threadId, turnId }, message);
  } finally {
    await adapter.close();
  }
}

function matchesPlaneCwd(cwd: string | null | undefined, root: string): boolean {
  if (cwd === root) return true;
  // Plane treats cwd as text, so at spaces or delimiters only the matched
  // path fragments are redacted. Compare the full projection, including any suffix.
  const reference = (fragment: string) => {
    const name = fragment.replace(/[.,;:]+$/, "").split(/[\\/]+/).filter(Boolean).at(-1) ?? "path";
    const digest = createHash("sha256").update(fragment).digest("hex").slice(0, 10);
    return `[redacted-path:${name}:${digest}]`;
  };
  const projected = root
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\s"'<>|)\]]+/gi, reference)
    .replace(/(?<![:/\p{L}\p{N}_])\/[^\s"'<>|)\]]+/gu, reference);
  return cwd === projected;
}

function rejected(message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_STEER_REJECTED", message);
}
