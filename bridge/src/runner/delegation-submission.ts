import { setTimeout as delay } from "node:timers/promises";
import {
  MAX_HANDOFF_BYTES,
  type AgentRunnerControlPlaneState,
  type AgentRunnerStatus
} from "../delegation/artifact-contracts.js";
import {
  CANCEL_UNRESOLVED_WARNING,
  type CancelIntentRecord
} from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { readResumeSourceBinding } from "../delegation/resume-source.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { isControlPlaneError, RepoReaderError } from "../runtime/errors.js";
import { isFileWriteError } from "../runtime/fs-helpers.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { GitService } from "../services/git-service.js";
import { evaluateCodexRunIntegrity } from "../services/codex-run-integrity.js";
import { codexRunPaths } from "../services/codex-run-paths.js";
import { assertDelegationAuthorization } from "../services/codex-task-policy.js";
import { indexedBaselineDrift } from "./observed-execution.js";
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
  buildObservedLifecycleStatus,
  controlPlaneCallFailed,
  controlPlaneOperationIdentityInvalid
} from "./delegation-observation.js";
import { projectWaitingForUserInput, recoverProjectedPause } from "./delegation-interactions.js";
import { mapObservedOperation, applyLifecycleStatus } from "./delegation-lifecycle.js";
import {
  STOP_INTENT_STATUS,
  guidanceWarning,
  loadStopIntent,
  recordLastFailure,
  requestRuntimeStop,
  attemptStopIntent
} from "./delegation-recovery.js";

const WORKER_ADMISSION_MS = 3_000;
const WORKER_PROBE_MS = 1_000;
const WORKER_POLL_MS = 250;
const SUBMIT_BUSY_RETRY_DELAY_MS = 150;

type SubmitRejectionCode = "CODEX_PROJECT_NOT_FOUND" | "INVALID_ARGUMENT" | "CODEX_WORKER_UNAVAILABLE" | "CODEX_PERMISSION_DENIED"
  | "CODEX_STATE_BUSY" | "RUNNER_SUBMIT_NOT_DISPATCHED";
type SubmissionRejectionCode = SubmitRejectionCode
  | "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
  | "RUNNER_WORKER_CHECK_FAILED"
  | "RUNNER_PERMISSION_UNCONFIRMED"
  | "PI_BASELINE_CHANGED_BEFORE_SUBMISSION"
  | "CODEX_BASELINE_CHANGED_BEFORE_SUBMISSION"
  | "RUNNER_HANDOFF_CHANGED_BEFORE_SUBMISSION";

async function readReadyPreflight(adapter: CodexControlPlaneAdapter, run: EligibleDelegationRun["run"]) {
  const preflight = await adapter.preflight(run.runner);
  if (!preflight.ok || !["ok", "ready", "warning"].includes(preflight.status)) {
    const accountBlocked = preflight.checks.some(({ name, status }) => name === "account" && status === "error");
    throw controlPlaneCallFailed("preflight", accountBlocked
      ? "Codex control-plane repository preflight is not ready: Codex account is not authenticated."
      : "Codex control-plane repository preflight is not ready.");
  }
  return preflight;
}

async function admitNewSubmission(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  adapter: CodexControlPlaneAdapter
): Promise<DelegationSubmissionStop | undefined> {
  // Spend at most half a short runtime budget on startup retries. Even a
  // sub-second task gets one local probe, not a full RPC timeout per try.
  const remaining = await consumer.remainingRuntimeMs(selected, status);
  const budget = remaining === null ? WORKER_ADMISSION_MS
    : Math.min(WORKER_ADMISSION_MS, Math.max(WORKER_POLL_MS, Math.floor(remaining / 2)));
  const deadline = performance.now() + budget;
  for (let retries = 0; ; retries++) {
    // A lost read-only probe must leave room to try again. All probes and
    // poll delays share one deadline, never the submit/recovery budget.
    const timeout = Math.min(WORKER_PROBE_MS, Math.max(1, Math.floor(deadline - performance.now())));
    const admission = await adapter.workerAdmission(timeout).catch((error: unknown) => {
      if (!isControlPlaneError(error)) throw error;
      return error;
    });
    const stop = await loadStopIntent(consumer, selected.repoId, selected.runId);
    if (stop) return closeStoppedUnboundRun(consumer, selected, status, stop);
    const failed = admission instanceof RepoReaderError;
    if (!failed && admission.ready) return;
    if (failed) await recordLastFailure(consumer, selected, admission.diagnostics, retries);
    const retryable = !failed || (admission.retryable
      && (admission.diagnostics.category === "timeout" || admission.diagnostics.category === "sqlite_busy"));
    if (retryable && deadline - performance.now() > 2 * WORKER_POLL_MS) {
      await delay(WORKER_POLL_MS);
      const stopped = await stopBeforeSubmission(consumer, selected, status);
      if (stopped) return stopped;
      if (performance.now() < deadline) continue;
    }
    // A probe failure is not evidence that the worker is incompatible.
    if (failed) return closeRejectedSubmission(consumer, selected, status, "RUNNER_WORKER_CHECK_FAILED", admission.code);
    await recordLastFailure(consumer, selected, {
      tool: "codex_get_worker_status", category: "worker_admission", worker_reason: admission.reason
    }, retries);
    return closeRejectedSubmission(consumer, selected, status, "CODEX_WORKER_UNAVAILABLE", admission.reason);
  }
}

function generatedThreadName(title: string, runId: string): string {
  // eslint-disable-next-line no-control-regex -- Display a single-line title without any control characters.
  const safeTitle = redactSensitiveText(title).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160);
  const timestamp = runId.slice(0, 10) + " " + runId.slice(11, 13) + ":" + runId.slice(13, 15) + ":" + runId.slice(15, 17) + "Z";
  return (safeTitle || "Delegation task") + " [" + timestamp + "]";
}

function conclusiveSubmitRejection(
  error: RepoReaderError,
  runner: ControlPlaneRunner,
  mayHaveSubmitted: boolean
): { code: SubmitRejectionCode; detail?: unknown } | undefined {
  const { tool, category, dispatched, upstream_code: code, submission_state } = error.diagnostics;
  // A different DB or project binding cannot disprove an earlier submit.
  if (tool !== "codex_submit_task" || mayHaveSubmitted) return undefined;
  if (dispatched === false || category === "not_connected") return { code: "RUNNER_SUBMIT_NOT_DISPATCHED", detail: error.code };
  if (code === "CODEX_STATE_BUSY" && category === "sqlite_busy" && submission_state === "not_committed") {
    return { code, detail: submission_state };
  }
  if (code === "CODEX_WORKER_UNAVAILABLE" && category === "worker_admission") return { code, detail: error.diagnostics.worker_reason };
  if (code === "CODEX_PERMISSION_DENIED" && category === "permission_denied") return { code, detail: error.diagnostics.field };
  if (code === "CODEX_PROJECT_NOT_FOUND" || (runner === "pi_rpc" && code === "INVALID_ARGUMENT")) {
    return { code, detail: runner === "pi_rpc" ? error.diagnostics.upstream_message : undefined };
  }
  return undefined;
}

async function validateSubmissionInputs(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  mayHaveSubmitted: boolean
): Promise<SubmissionRejectionCode | undefined> {
  const { manifest } = selected.run;
  const paths = codexRunPaths(selected.runId);
  const prompt = await readSafeRunArtifact(selected.root, paths.promptPath, MAX_HANDOFF_BYTES);
  try {
    if (!evaluateCodexRunIntegrity(manifest, prompt, paths).integrity.manifest_bound) {
      throw policyBlocked("handoff_changed", "The bound task changed before submission.");
    }
    const repo = consumer.registry.get(selected.repoId);
    await assertDelegationAuthorization(selected.root, manifest, repo.writes, repo.operations);
  } catch (error) {
    // An earlier submit may still be live. A changed policy or task must
    // prevent its replay without inventing a terminal for that operation.
    if (mayHaveSubmitted || !(error instanceof RepoReaderError)) throw error;
    return "RUNNER_HANDOFF_CHANGED_BEFORE_SUBMISSION";
  }
  if (!mayHaveSubmitted) {
    const git = new GitService(selected.root);
    const gitStatus = await git.status();
    const [fingerprint, currentPathStates] = await Promise.all([
      git.worktreeFingerprint(gitStatus.files), git.pathStates(manifest.baseline.initial_changed_paths, true)
    ]);
    const changedPaths = indexedBaselineDrift(manifest, currentPathStates);
    if (gitStatus.head_sha !== manifest.baseline.head_sha
      || (manifest.baseline.branch !== undefined && gitStatus.branch !== manifest.baseline.branch)
      || fingerprint !== manifest.baseline.worktree_fingerprint
      || changedPaths.length > 0) {
      return runnerFor(selected.run) === "pi_rpc" ? "PI_BASELINE_CHANGED_BEFORE_SUBMISSION" : "CODEX_BASELINE_CHANGED_BEFORE_SUBMISSION";
    }
  }
}

async function stopBeforeSubmission(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus
): Promise<DelegationSubmissionStop | undefined> {
  const intent = await loadStopIntent(consumer, selected.repoId, selected.runId);
  if (intent) return closeStoppedUnboundRun(consumer, selected, status, intent);
  if (await consumer.remainingRuntimeMs(selected, status) === 0) {
    return closeStoppedUnboundRun(consumer, selected, status, await requestRuntimeStop(consumer, selected));
  }
}

function assertSubmittedOperation(
  operation: ControlPlaneOperation,
  projectId: string | undefined,
  state: AgentRunnerControlPlaneState
): asserts operation is ControlPlaneOperation & { projectId: string } {
  const projectMismatch = operation.projectId === null
    || (projectId !== undefined && operation.projectId !== projectId);
  if (
    operation.clientRequestId !== state.client_request_id
    || operation.operationType !== state.operation_type
    || (state.resume_thread_id !== undefined && operation.threadId !== state.resume_thread_id)
    || projectMismatch
  ) {
    throw projectMismatch
      ? controlPlaneResponseInvalid("codex_submit_task")
      : controlPlaneOperationIdentityInvalid("codex_submit_task");
  }
}

function inconsistentStartAttempt(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_INTERACTION_INVALID",
    "Settled start attempt has no durable control-plane operation binding."
  );
}

function controlPlaneResponseInvalid(tool?: "codex_submit_task"): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a project identity that does not match preflight.",
    { diagnostics: { category: "project_identity", tool } }
  );
}

export async function reconcileOwnedSubmission(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus
): Promise<DelegationSubmissionResult> {
  const stateStore = new ControlPlaneStateStore(selected.root);
  const attemptStore = consumer.attemptsFor(selected.root);
  const runner = runnerFor(selected.run);
  const pi = runner === "pi_rpc";
  let state = await stateStore.read(selected.repoId, selected.runId);
  if (state !== undefined) assertSubmissionMode(selected, state);
  const attempt = await attemptStore.readStart(selected.repoId, selected.runId, runner);
  if (state?.projection) {
    status = await recoverProjectedPause(consumer, selected, status, state.projection);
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
  const { manifest } = selected.run;
  // The submit target is checkpointed before dispatch. Accounting alone is
  // not submission evidence: it can start after a connection error.
  const mayHaveSubmitted = state?.project_id != null || state?.pi_cwd_submission === true;
  let stopIntent = await loadStopIntent(consumer, selected.repoId, selected.runId);
  if (!hasOperationBinding && stopIntent === undefined && await consumer.remainingRuntimeMs(selected, status) === 0) {
    stopIntent = await requestRuntimeStop(consumer, selected);
  }
  if (stopIntent !== undefined && !hasOperationBinding && !mayHaveSubmitted) {
    return await closeStoppedUnboundRun(consumer, selected, status, stopIntent);
  }

  if (attempt?.state === "settled" && !hasOperationBinding) {
    throw inconsistentStartAttempt();
  }

  if (status.status === "awaiting_input" && !hasOperationBinding) {
    throw controlPlaneBindingMissing();
  }
  const controlPlane = consumer.requireControlPlane();

  // Establish the durable run identity before opening the external control
  // plane. This leaves a validated checkpoint even if health/preflight or
  // the subsequent submit call fails.
  if (state === undefined) {
    const resumeFrom = selected.run.runner.resume_from_run_id;
    state = await stateStore.create({
      repo_id: selected.repoId,
      run_id: selected.runId,
      provider: runner,
      ...(resumeFrom === undefined ? {} : { resume_from_run_id: resumeFrom }),
      ...(pi || resumeFrom !== undefined ? {} : {
        thread_name: generatedThreadName(manifest.title, selected.runId)
      })
    });
  }

  const adapter = consumer.createAdapterFor(selected, controlPlane);
  try {
    if (state.operation_id !== null) {
      await connectHealthyAdapter(adapter);
      let expectedProjectId = state.project_id;
      if (expectedProjectId === null) {
        // Pi bindings always carry a project ID (enforced by the state schema),
        // so a null one here can only be a Codex state awaiting preflight.
        const preflight = await readReadyPreflight(adapter, selected.run);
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

    let projectId: string | undefined;
    try {
      await connectHealthyAdapter(adapter);
      // Replays use the original target (explicit ID or cwd), not new configuration.
      if (pi) {
        if (!state.pi_cwd_submission) {
          projectId = state.project_id ?? consumer.registry.get(selected.repoId).pi_project_id;
        }
      } else {
        // A checkpointed submission is a lookup only. Reapplying today's
        // defaults could hide yesterday's accepted operation after a lost ACK.
        if (state.project_id !== null) {
          projectId = state.project_id;
        } else {
          const preflight = await readReadyPreflight(adapter, selected.run);
          // A legacy Plane and its matching legacy worker can both be healthy
          // while silently dropping explicit permissions. Require a resolution
          // for each requested field before checkpointing any new dispatch.
          const policy = preflight.runtimePolicy;
          const { sandbox, approval_policy } = selected.run.runner;
          const missing = sandbox && (policy?.requestedSandbox !== sandbox || policy.effectiveSandbox !== sandbox)
            ? "sandbox" : approval_policy && (policy?.requestedApprovalPolicy !== approval_policy
              || policy.effectiveApprovalPolicy !== approval_policy) ? "approval_policy" : undefined;
          if (missing) {
            await recordLastFailure(consumer, selected, { tool: "codex_preflight_project_run", category: "configuration" });
            return await closeRejectedSubmission(consumer, selected, status, "RUNNER_PERMISSION_UNCONFIRMED", missing);
          }
          projectId = preflight.projectId;
        }
      }
    } catch (error) {
      // A missing executable or account can fail these checks even when
      // the worker registry is readable. Diagnose missing workers only on
      // first contact; readiness never overrides health or preflight.
      if (!mayHaveSubmitted && isControlPlaneError(error)
        && (error.diagnostics.category === "health" || error.diagnostics.category === "preflight")) {
        const stopped = await admitNewSubmission(consumer, selected, status, adapter);
        if (stopped) return stopped;
      }
      // A prior submission checkpoint may hide a live operation. Preflight
      // alone cannot rule it out, so only close a first-contact rejection.
      if (
        status.status !== "claimed"
        || mayHaveSubmitted
        || !(error instanceof RepoReaderError)
        || error.code !== "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
        || error.diagnostics.tool !== "codex_preflight_project_run"
      ) throw error;
      const { upstream_code: code, field } = error.diagnostics;
      if (code === "CODEX_PERMISSION_DENIED") {
        await recordLastFailure(consumer, selected, error.diagnostics);
        return await closeRejectedSubmission(consumer, selected, status, code, typeof field === "string" ? field : undefined);
      }
      if (attempt !== undefined || code !== "INVALID_ARGUMENT") throw error;
      await recordLastFailure(consumer, selected, error.diagnostics);
      return await closeRejectedSubmission(consumer, selected, status, error.code);
    }
    if (mayHaveSubmitted) {
      // Older servers could ignore existing_only and create a replacement.
      // Verify the protocol, but never require a live worker for a lookup.
      await adapter.workerAdmission(WORKER_ADMISSION_MS);
    } else {
      const stopped = await admitNewSubmission(consumer, selected, status, adapter);
      if (stopped) return stopped;
    }
    // Revalidate the handoff and baseline *after* any worker startup wait.
    const rejection = await validateSubmissionInputs(consumer, selected, mayHaveSubmitted);
    if (rejection) return await closeRejectedSubmission(consumer, selected, status, rejection);
    if (!mayHaveSubmitted && state.operation_type === "start_chat") {
      await consumer.refreshOwnedLease(selected);
      state = await stateStore.update(selected.repoId, selected.runId, pi && projectId === undefined
        ? { pi_cwd_submission: true }
        : { project_id: projectId });
    }
    if (state.resume_from_run_id !== undefined) {
      if (state.resume_thread_id === undefined) {
        const source = await readResumeSourceBinding(selected.root, selected.repoId, selected.runId, state.resume_from_run_id, runner);
        const prior = await readBoundOperation(adapter, bindingFromState(source));
        const resumable = prior.reconciliationState?.trustedTerminal && (pi
          ? TERMINAL_OPERATION_STATUSES.has(prior.status) && prior.turnId !== null
          : prior.status === "completed");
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
        throw controlPlaneResponseInvalid();
      }
    }
    // A request can arrive while health, preflight or the resume lookup is
    // in flight. Do not launch new work to cancel it. If a prior submission
    // is uncertain, retain the original request identity for reconciliation.
    if (!mayHaveSubmitted) {
      const stopped = await stopBeforeSubmission(consumer, selected, status);
      if (stopped) return stopped;
    }
    await attemptStore.beginStart(
      selected.repoId,
      selected.runId,
      status.started_at ?? undefined,
      runner
    );

    const piBudget = pi
      ? (await consumer.runtimeReaderFor(selected.root).read(selected.run, status, [])).effective_max_runtime_ms
      : null;
    const request = {
      workerAdmission: mayHaveSubmitted ? "existing_only" : "require_compatible",
      resumeThreadId: state.resume_thread_id,
      threadName: pi
        ? generatedThreadName(manifest.title, selected.runId)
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
    } as const;
    let operation;
    for (let retries = 0; ; retries++) {
      try {
        operation = await adapter.submit(selected.runId, request);
        break;
      } catch (error) {
        if (status.status !== "claimed" || !(error instanceof RepoReaderError)) throw error;
        const rejected = conclusiveSubmitRejection(error, runner, mayHaveSubmitted);
        if (!rejected) throw error;
        const { code, detail } = rejected;
        await recordLastFailure(consumer, selected, error.diagnostics, retries);
        // Retry only this process's first transaction, on proof that it did
        // not commit. A lost response or a restart stays lookup-only.
        if (code === "CODEX_STATE_BUSY" && retries === 0) {
          await delay(SUBMIT_BUSY_RETRY_DELAY_MS);
          const rejection = await validateSubmissionInputs(consumer, selected, false);
          if (rejection) return await closeRejectedSubmission(consumer, selected, status, rejection);
          await consumer.refreshOwnedLease(selected);
          const stopped = await stopBeforeSubmission(consumer, selected, status);
          if (stopped) return stopped;
          continue;
        }
        return await closeRejectedSubmission(consumer, selected, status, code, typeof detail === "string" ? detail : undefined);
      }
    }
    // Legacy starts saved a provisional project ID before canonicalization.
    // Only a root-bound preflight can confirm a different ID on lookup;
    // never change a named start, continuation or an already bound operation.
    if (mayHaveSubmitted && !pi && state.operation_type === "start_chat"
      && state.thread_name === undefined && operation.projectId !== projectId) {
      projectId = (await readReadyPreflight(adapter, selected.run)).projectId;
    }
    assertSubmittedOperation(operation, projectId, state);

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
    await recordSteeringRuntime(consumer.registry, selected.repoId, operation.operationId, consumer.requireControlPlane().routing);
  } catch (error) {
    if (!isFileWriteError(error)) throw error;
    if (!status.warnings.includes(STEERING_WRITE_FAILED)) {
      status = await store.writeStatus({
        ...status, revision: status.revision + 1, updated_at: consumer.now().toISOString(),
        warnings: [...status.warnings, STEERING_WRITE_FAILED]
      });
    }
  }
  const observed = buildSubmittedObservation(selected, status, operation);
  if (status.status === "awaiting_input" || (TERMINAL_OPERATION_STATUSES.has(operation.status)
    && (status.status === "running" || operation.reconciliationState != null))) {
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
    nextStatus = await store.writeStatus(buildObservedLifecycleStatus(status, "running", consumer.now().toISOString()));
  }
  if (nextStatus.status === "running") {
    await store.appendEventIfAbsent({
      repo_id: selected.repoId,
      run_id: selected.runId,
      event_type: "started",
      timestamp: nextStatus.updated_at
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
  const subject = { repoId: selected.repoId, runId: selected.runId, root: selected.root, run: selected.run, status };
  const summary = detail ? `${code}: ${detail}` : code;
  await consumer.refreshOwnedLease(selected);
  await consumer.accrueRuntimeCharge(selected, status);
  const written = await applyLifecycleStatus(consumer, subject, { submissionRejection: summary });
  if (written.status !== "failed") return { ...subject, status: written, submissionStopReason: "stopped" };
  return {
    ...subject, status: written, submissionStopReason: "terminal",
    ...(code === "CODEX_WORKER_UNAVAILABLE" || code === "RUNNER_WORKER_CHECK_FAILED" ? { admissionFailure: code } : {})
  };
}

/** Close a recorded stop once local or upstream evidence rules out an operation. */
async function closeStoppedUnboundRun(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  intent: CancelIntentRecord
): Promise<DelegationSubmissionStop> {
  const statusValue = STOP_INTENT_STATUS[intent.reason];
  await consumer.refreshOwnedLease(selected);
  await consumer.accrueRuntimeCharge(selected, status);
  const written = await applyLifecycleStatus(
    consumer,
    {
      repoId: selected.repoId,
      runId: selected.runId,
      root: selected.root,
      run: selected.run,
      status
    },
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
