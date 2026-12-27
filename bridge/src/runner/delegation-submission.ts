import {
  AgentRunnerAttemptSchema,
  formatClientRequestId,
  MAX_HANDOFF_BYTES,
  type AgentRunnerAttempt,
  type AgentRunnerControlPlaneState,
  type AgentRunnerStatus
} from "../delegation/artifact-contracts.js";
import {
  CANCEL_UNRESOLVED_WARNING,
  CancelIntentStore,
  type CancelIntentRecord
} from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { readResumeSourceBinding } from "../delegation/resume-source.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { hasFsErrorCode } from "../runtime/fs-helpers.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { GitService } from "../services/git-service.js";
import { evaluateCodexRunIntegrity } from "../services/codex-run-integrity.js";
import { codexRunPaths } from "../services/codex-run-paths.js";
import { hasBoundReviewGate } from "../services/delegation-gate-service.js";
import { indexedBaselineDrift } from "../services/codex-review-evidence.js";
import type { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import { recordSteeringRuntime, STEERING_WRITE_FAILED } from "./steering-runtime.js";
import { runnerFor } from "./delegation-binding.js";
import { controlPlaneObservation, type ControlPlaneOperation, type ControlPlaneRunner } from "./control-plane-contracts.js";
import {
  type ConsumerSession,
  bindingFromState,
  assertSubmissionMode,
  policyBlocked,
  controlPlaneBindingMissing
} from "./delegation-session.js";
import type {
  EligibleDelegationRun,
  SubmittedDelegationRun,
  DelegationSubmissionStop,
  DelegationSubmissionResult
} from "./delegation-consumer-types.js";
import {
  TERMINAL_OPERATION_STATUSES,
  buildSubmittedObservation,
  connectHealthyAdapter,
  readBoundOperation,
  buildRunningStatus,
  controlPlaneCallFailed,
  controlPlaneOperationIdentityInvalid
} from "./delegation-observation.js";
import { projectWaitingForUserInput } from "./delegation-interactions.js";
import { mapObservedOperation, applyLifecycleStatus } from "./delegation-lifecycle.js";
import {
  STOP_INTENT_STATUS,
  guidanceWarning,
  loadStopIntent,
  requestRuntimeStop,
  attemptStopIntent
} from "./delegation-recovery.js";

type SubmitRejectionCode = "CODEX_PROJECT_NOT_FOUND" | "INVALID_ARGUMENT";
type SubmissionRejectionCode = SubmitRejectionCode
  | "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
  | "PI_BASELINE_CHANGED_BEFORE_SUBMISSION"
  | "CODEX_BASELINE_CHANGED_BEFORE_SUBMISSION"
  | "RUNNER_HANDOFF_CHANGED_BEFORE_SUBMISSION";

async function readReadyPreflight(adapter: CodexControlPlaneAdapter) {
  const preflight = await adapter.preflight();
  if (!preflight.ok || !["ok", "ready", "warning"].includes(preflight.status)) {
    const accountBlocked = preflight.checks.some(({ name, status }) => name === "account" && status === "error");
    throw controlPlaneCallFailed("preflight", accountBlocked
      ? "Codex control-plane repository preflight is not ready: Codex account is not authenticated."
      : "Codex control-plane repository preflight is not ready.");
  }
  return preflight;
}

function generatedThreadName(title: string | undefined, runId: string): string {
  // eslint-disable-next-line no-control-regex -- Display a single-line title without any control characters.
  const safeTitle = redactSensitiveText(title ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160);
  const timestamp = runId.slice(0, 10) + " " + runId.slice(11, 13) + ":" + runId.slice(13, 15) + ":" + runId.slice(15, 17) + "Z";
  return (safeTitle || "Delegation task") + " [" + timestamp + "]";
}

function conclusiveSubmitRejection(
  error: RepoReaderError,
  runner: ControlPlaneRunner,
  mayHaveSubmitted: boolean
): SubmitRejectionCode | undefined {
  const { tool, upstream_code: code } = error.diagnostics;
  if (tool !== "codex_submit_task") return undefined;
  // Pi validates before its idempotency lookup; Codex resolves its project
  // after the lookup, so its project-not-found still rules out a prior submit.
  if (runner === "pi_rpc" && mayHaveSubmitted) return undefined;
  if (code === "CODEX_PROJECT_NOT_FOUND" || (runner === "pi_rpc" && code === "INVALID_ARGUMENT")) return code;
  return undefined;
}

function assertSubmittedOperation(
  operation: ControlPlaneOperation,
  repoId: string,
  runId: string,
  projectId: string | undefined,
  state: AgentRunnerControlPlaneState
): asserts operation is ControlPlaneOperation & { projectId: string } {
  const projectMismatch = operation.projectId === null
    || (projectId !== undefined && operation.projectId !== projectId);
  if (
    operation.clientRequestId !== formatClientRequestId(repoId, runId)
    || operation.operationType !== state.operation_type
    || (state.resume_thread_id !== undefined && operation.threadId !== state.resume_thread_id)
    || operation.operationId.length === 0
    || projectMismatch
  ) {
    throw projectMismatch
      ? controlPlaneResponseInvalid("project_identity")
      : controlPlaneOperationIdentityInvalid();
  }
}

function assertStartAttempt(attempt: AgentRunnerAttempt, repoId: string, runId: string, runner: ControlPlaneRunner): void {
  const parsed = AgentRunnerAttemptSchema.safeParse(attempt);
  if (
    !parsed.success
    || parsed.data.repo_id !== repoId
    || parsed.data.run_id !== runId
    || parsed.data.provider !== runner
    || parsed.data.operation !== "start"
    || parsed.data.turn_index !== 0
  ) {
    throw new RepoReaderError(
      "RUNNER_INTERACTION_INVALID",
      "Runner attempt is not a valid codex start checkpoint."
    );
  }
}

function inconsistentStartAttempt(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_INTERACTION_INVALID",
    "Settled start attempt has no durable control-plane operation binding."
  );
}

function controlPlaneResponseInvalid(category: "project_identity"): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a project identity that does not match preflight.",
    { diagnostics: { category } }
  );
}

export async function reconcileOwnedSubmission(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  allowSubmit: boolean
): Promise<DelegationSubmissionResult> {
  const stateStore = new ControlPlaneStateStore(selected.root);
  const attemptStore = consumer.attemptsFor(selected.root);
  const runner = runnerFor(selected.run);
  const pi = runner === "pi_rpc";
  let state = await stateStore.read(selected.repoId, selected.runId);
  if (state !== undefined) assertSubmissionMode(selected, state);
  const attempt = await attemptStore.read(selected.repoId, selected.runId);
  if (attempt !== undefined) {
    assertStartAttempt(attempt, selected.repoId, selected.runId, runner);
  }

  // A recorded stop intent outranks every submission decision. Closing the
  // run locally with the intent as its evidence is only safe when the run
  // provably never reached upstream, which is exactly the claim to submit
  // window: no operation is bound and no submission checkpoint exists. A
  // checkpoint means a submit call may have been issued before it, so the
  // intent must not turn uncertain upstream execution into a confirmed
  // termination: the reconciliation below re-converges the binding
  // idempotently, and the bound path delivers the stop against the operation
  // it names.
  const hasOperationBinding = state !== undefined && state.operation_id !== null;
  const manifest = selected.run.manifest as DelegationRunManifestV3;
  // New observed runs and Pi checkpoint the target before submit. Accounting
  // alone is not evidence: it can start after a connection error.
  const mayHaveSubmitted = pi || manifest.result_mode
    ? state?.project_id != null || state?.pi_cwd_submission === true
    : attempt !== undefined;
  let stopIntent = await loadStopIntent(consumer, selected.repoId, selected.runId);
  if (!hasOperationBinding && stopIntent === undefined && await consumer.remainingRuntimeMs(selected, status) === 0) {
    stopIntent = await requestRuntimeStop(consumer, selected);
  }
  if (stopIntent !== undefined && !hasOperationBinding && !mayHaveSubmitted) {
    return await closeStoppedUnboundRun(consumer, selected, status, stopIntent);
  }

  if (attempt?.state === "settled" && (state === undefined || state.operation_id === null)) {
    throw inconsistentStartAttempt();
  }

  if (status.status === "awaiting_input" && (state === undefined || state.operation_id === null)) {
    throw controlPlaneBindingMissing();
  }
  if (state?.operation_id === null && !allowSubmit) {
    throw controlPlaneBindingMissing();
  }
  const controlPlane = consumer.requireControlPlane();

  // Establish the durable run identity before opening the external control
  // plane. This leaves a validated checkpoint even if health/preflight or
  // the subsequent submit call fails.
  if (state === undefined && allowSubmit) {
    const resumeFrom = selected.run.runner.resume_from_run_id;
    state = await stateStore.create({
      repo_id: selected.repoId,
      run_id: selected.runId,
      provider: runner,
      ...(resumeFrom === undefined ? {} : { resume_from_run_id: resumeFrom }),
      ...(pi || resumeFrom !== undefined ? {} : {
        thread_name: generatedThreadName(manifest.schema_version === 3 ? manifest.title : undefined, selected.runId)
      })
    });
  }

  const adapter = consumer.createAdapterFor(selected, controlPlane);
  try {
    await connectHealthyAdapter(adapter);

    if (state?.operation_id !== null && state !== undefined) {
      let expectedProjectId = state.project_id;
      if (expectedProjectId === null) {
        // Pi bindings always carry a project ID (enforced by the state schema),
        // so a null one here can only be a Codex state awaiting preflight.
        const preflight = await readReadyPreflight(adapter);
        expectedProjectId = preflight.projectId;
      }

      const binding = bindingFromState(state, expectedProjectId);
      const operation = await readBoundOperation(adapter, binding);
      state = await consumer.cacheExternalStatus(selected, operation, state) ?? state;
      const guidance = guidanceWarning(operation.nextRecommendedAction);
      await attemptStore.settleStart(
        selected.repoId,
        selected.runId,
        status.started_at ?? undefined,
        runner
      );
      consumer.rememberBinding(selected.repoId, selected.runId, state);
      // A recorded stop is delivered for a live turn only: an upstream status
      // that is already terminal is exactly the evidence the stop was waiting
      // for, and it must reach the mapping path untouched.
      let stopped;
      if (!TERMINAL_OPERATION_STATUSES.has(operation.status)) {
        if (stopIntent === undefined && await consumer.remainingRuntimeMs(selected, status) === 0) {
          await requestRuntimeStop(consumer, selected, binding.operationId);
        }
        stopped = await attemptStopIntent(consumer, selected, operation, adapter);
      }
      const reconciled = await convergeLocalSubmission(consumer, selected, status, operation, adapter);
      const warnings = (stopped?.state === "unresolved" ? [CANCEL_UNRESOLVED_WARNING] : [])
        .concat(guidance === undefined ? [] : [guidance]);
      return warnings.length === 0 ? reconciled : { ...reconciled, warnings };
    }

    if (!allowSubmit) {
      throw controlPlaneBindingMissing();
    }

    let projectId: string | undefined;
    try {
      // Replays use the original target (explicit ID or cwd), not new configuration.
      if (pi) {
        if (!state?.pi_cwd_submission) {
          projectId = state?.project_id ?? consumer.registry.get(selected.repoId).pi_project_id;
        }
      } else {
        projectId = (await readReadyPreflight(adapter)).projectId;
      }
    } catch (error) {
      // A prior submission checkpoint may hide a live operation. Preflight
      // alone cannot rule it out, so only close a first-contact rejection.
      if (
        status.status !== "claimed"
        || attempt !== undefined
        || !(error instanceof RepoReaderError)
        || error.code !== "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
        || error.diagnostics?.tool !== "codex_preflight_project_run"
        || error.diagnostics?.upstream_code !== "INVALID_ARGUMENT"
      ) throw error;
      return await closeRejectedSubmission(consumer, selected, status, error.code);
    }
    if (state === undefined) {
      throw controlPlaneBindingMissing();
    }
    if (manifest.result_mode) {
      const paths = codexRunPaths(selected.runId);
      const [prompt, gateBound] = await Promise.all([
        readSafeRunArtifact(selected.root, paths.promptPath, MAX_HANDOFF_BYTES),
        hasBoundReviewGate(selected.root, manifest)
      ]);
      if (!gateBound || !evaluateCodexRunIntegrity(manifest, prompt, paths).integrity.manifest_bound) {
        // A lost submit acknowledgement could hide a live operation. Never
        // turn an uncertain replay into a spurious local terminal.
        if (mayHaveSubmitted) throw policyBlocked("handoff_changed", "Restore the bound task before retrying submission.");
        return await closeRejectedSubmission(consumer, selected, status, "RUNNER_HANDOFF_CHANGED_BEFORE_SUBMISSION");
      }
    }
    if ((pi || manifest.result_mode) && !mayHaveSubmitted) {
      const git = new GitService(selected.root);
      const gitStatus = await git.status();
      const [fingerprint, currentPathStates] = await Promise.all([
        git.worktreeFingerprint(gitStatus.files), git.pathStates(manifest.baseline.initial_changed_paths, true)
      ]);
      const changedPaths = indexedBaselineDrift(manifest, currentPathStates);
      if (gitStatus.head_sha !== manifest.baseline.head_sha
        || fingerprint !== manifest.baseline.worktree_fingerprint
        || changedPaths.length > 0) {
        return await closeRejectedSubmission(consumer, selected, status,
          pi ? "PI_BASELINE_CHANGED_BEFORE_SUBMISSION" : "CODEX_BASELINE_CHANGED_BEFORE_SUBMISSION");
      }
      if (state.operation_type === "start_chat") {
        await consumer.refreshOwnedLease(selected);
        state = await stateStore.update(selected.repoId, selected.runId, pi && projectId === undefined
          ? { pi_cwd_submission: true }
          : { project_id: projectId });
      }
    }
    if (state.resume_from_run_id !== undefined) {
      if (state.resume_thread_id === undefined) {
        const source = await readResumeSourceBinding(selected.root, selected.repoId, selected.runId, state.resume_from_run_id, runner);
        const prior = await readBoundOperation(adapter, bindingFromState(source));
        const resumable = pi
          ? TERMINAL_OPERATION_STATUSES.has(prior.status) && prior.turnId !== null
          : prior.status === "completed";
        if (!resumable || prior.threadId === null || prior.projectId === null
          || (projectId !== undefined && prior.projectId !== projectId)) {
          throw policyBlocked("invalid_resume_source", pi
            ? "The source Pi operation must be terminal with an accepted prompt and a matching project."
            : "The source operation must be completed and have a matching resumable Codex thread.");
        }
        projectId = prior.projectId;
        // Checkpoint the exact target before submission. Lost acknowledgments
        // retry the same operation request and thread, never a new thread.
        await consumer.refreshOwnedLease(selected);
        state = await stateStore.update({
          repo_id: selected.repoId,
          run_id: selected.runId,
          project_id: projectId,
          resume_thread_id: prior.threadId,
          ...(source.thread_name === undefined ? {} : { thread_name: source.thread_name })
        });
      }
      if (state.project_id !== projectId || state.resume_thread_id === undefined) {
        throw controlPlaneResponseInvalid("project_identity");
      }
    }
    // A request can arrive while health, preflight or the resume lookup is
    // in flight. Do not launch new work to cancel it. If a prior submission
    // is uncertain, retain the original request identity for reconciliation.
    if (!mayHaveSubmitted) {
      const intent = await loadStopIntent(consumer, selected.repoId, selected.runId);
      if (intent) return await closeStoppedUnboundRun(consumer, selected, status, intent);
    }
    await attemptStore.beginStart(
      selected.repoId,
      selected.runId,
      status.started_at ?? undefined,
      runner
    );

    let operation;
    try {
      const piBudget = pi
        ? (await consumer.runtimeReaderFor(selected.root).read(selected.run, status, [])).effective_max_runtime_ms
        : null;
      operation = await adapter.submit(selected.runId, {
        resumeThreadId: state.resume_thread_id,
        threadName: pi
          ? generatedThreadName(manifest.schema_version === 3 ? manifest.title : undefined, selected.runId)
          : state.thread_name,
        model: selected.run.runner.model,
        reasoning_effort: selected.run.runner.reasoning_effort,
        sandbox: selected.run.runner.sandbox,
        approval_policy: selected.run.runner.approval_policy,
        piProjectId: pi ? projectId : undefined,
        timeout_seconds: piBudget === null ? undefined : Math.ceil(piBudget / 1_000),
        provider: selected.run.runner.provider,
        model_id: selected.run.runner.model_id,
        thinking_level: selected.run.runner.thinking_level
      });
    } catch (error) {
      if (status.status !== "claimed" || !(error instanceof RepoReaderError)) throw error;
      const code = conclusiveSubmitRejection(error, runner, mayHaveSubmitted);
      if (code === undefined) throw error;
      const detail = error.diagnostics.upstream_message;
      return await closeRejectedSubmission(consumer, selected, status, code, pi && typeof detail === "string" ? detail : undefined);
    }
    assertSubmittedOperation(operation, selected.repoId, selected.runId, projectId, state);

    state = await stateStore.bindSubmission({
      repo_id: state.repo_id,
      run_id: state.run_id,
      operation_id: operation.operationId,
      project_id: operation.projectId,
      last_external_status: operation.status,
      observation: controlPlaneObservation(operation)
    });
    await attemptStore.settleStart(
      selected.repoId,
      selected.runId,
      status.started_at ?? undefined,
      runner
    );
    consumer.rememberBinding(selected.repoId, selected.runId, state);
    // The convergence is awaited before the `finally` closes the adapter. A
    // submission promise returned without `await` from inside that window can
    // reject while the close is still in flight, which is reported as an
    // unhandled rejection and, under Node's default policy, ends the process.
    return await convergeLocalSubmission(consumer, selected, status, operation, adapter);
  } finally {
    await adapter.close();
  }
}

async function convergeLocalSubmission(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  operation: ControlPlaneOperation,
  adapter: CodexControlPlaneAdapter
): Promise<SubmittedDelegationRun> {
  // Steering is optional: a private state directory unavailable to this account
  // must not turn an already accepted submission into a failed run.
  const store = new DelegationRunStore(selected.root);
  try {
    await recordSteeringRuntime(consumer.registry, selected.repoId, operation.operationId);
  } catch (error) {
    if (!hasFsErrorCode(error, "EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EIO")) {
      throw error;
    }
    if (!status.warnings.includes(STEERING_WRITE_FAILED)) {
      status = await store.writeStatus({
        ...status, revision: status.revision + 1, updated_at: consumer.now().toISOString(),
        warnings: [...status.warnings, STEERING_WRITE_FAILED]
      });
    }
  }
  const observed = buildSubmittedObservation(selected, status, operation);
  if (status.status === "awaiting_input") {
    const mapped = await mapObservedOperation(consumer, observed, adapter);
    return mapped.stopReason === undefined
      ? mapped.observed
      : { ...mapped.observed, recoveryStopReason: mapped.stopReason };
  }
  if (operation.status === "waiting_for_user_input" && !await loadStopIntent(consumer, selected.repoId, selected.runId)) {
    return await projectWaitingForUserInput(consumer, observed, adapter);
  }

  let nextStatus = status;
  if (status.status === "claimed") {
    nextStatus = await store.writeStatus(buildRunningStatus(status, new Date().toISOString()));
  }
  if (nextStatus.status === "running") {
    await store.appendEventIfAbsent({
      repo_id: selected.repoId,
      run_id: selected.runId,
      event_type: "started"
    });
  }
  return buildSubmittedObservation(selected, nextStatus, operation);
}

async function closeRejectedSubmission(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  code: SubmissionRejectionCode,
  detail?: string
): Promise<DelegationSubmissionStop> {
  const intent = await loadStopIntent(consumer, selected.repoId, selected.runId);
  if (intent !== undefined) return await closeStoppedUnboundRun(consumer, selected, status, intent);
  const subject = { repoId: selected.repoId, runId: selected.runId, root: selected.root, run: selected.run, status };
  const summary = detail ? `${code}: ${detail}` : code;
  const failed = await applyLifecycleStatus(consumer, { ...subject, summary }, "failed", "failed");
  return { ...subject, status: failed, submissionStopReason: "terminal" };
}

/** Close a recorded stop once local or upstream evidence rules out an operation. */
async function closeStoppedUnboundRun(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  intent: CancelIntentRecord
): Promise<DelegationSubmissionStop> {
  const statusValue = STOP_INTENT_STATUS[intent.reason];
  // First writer wins: this repairs an artifact that vanished between the read
  // and this write, and is a byte-identical no-op for the one already read.
  await new CancelIntentStore(selected.root, consumer.now).requestCancel({
    repoId: selected.repoId,
    runId: selected.runId,
    reason: intent.reason,
    operationId: intent.operation_id,
    singleAttempt: intent.single_attempt
  });
  const written = await applyLifecycleStatus(
    consumer,
    {
      repoId: selected.repoId,
      runId: selected.runId,
      root: selected.root,
      run: selected.run,
      status
    },
    statusValue,
    statusValue
  );
  return {
    repoId: selected.repoId,
    runId: selected.runId,
    root: selected.root,
    run: selected.run,
    status: written,
    submissionStopReason: "stopped"
  };
}
