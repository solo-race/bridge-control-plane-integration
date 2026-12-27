import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { reanchorAttemptRuntime } from "../delegation/runtime-accounting.js";
import { RepoReaderError } from "../runtime/errors.js";
import { publicAgentRunObservation } from "../services/agent-run-observation.js";
import type { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import { terminalEvidence } from "./git-evidence-finalizer.js";
import type { ConsumerSession } from "./delegation-session.js";
import type {
  ClaimedDelegationRun,
  DelegationRunSelectionInput,
  SubmittedDelegationRun,
  DelegationPollStopReason
} from "./delegation-consumer-types.js";
import {
  type LifecycleStatusValue,
  TERMINAL_OPERATION_STATUSES,
  withSubmittedObservation,
  buildRunningStatus,
  buildObservedLifecycleStatus,
  controlPlaneStateSummary,
  lifecycleEvidenceInvalid
} from "./delegation-observation.js";
import { projectWaitingForUserInput } from "./delegation-interactions.js";
import { STOP_INTENT_STATUS, loadStopIntent } from "./delegation-recovery.js";

type MappedObservation = {
  observed: SubmittedDelegationRun;
  stopReason?: Exclude<DelegationPollStopReason, "poll_not_recommended" | "runtime_budget_exhausted">;
};

type LifecycleEventType = "input_requested" | "failed" | "canceled" | "timed_out";

/** A run plus the bounded upstream summary an observed transition carries. */
type LifecycleSubject = ClaimedDelegationRun & { summary?: string };

function awaitingInputRecoveryInvalid(reason: string): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Awaiting-input recovery observed an upstream state that cannot authoritatively resume execution.",
    { diagnostics: { category: "awaiting_input_recovery", reason } }
  );
}

function controlPlaneOperationStatusInvalid(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned an unsupported operation status.",
    { diagnostics: { category: "schema", field: "status" } }
  );
}

export async function observeAndMapSubmitted(
  consumer: ConsumerSession,
  input: DelegationRunSelectionInput
): Promise<SubmittedDelegationRun> {
  return withSubmittedObservation(consumer, input, "cache_status", async (observed, adapter) =>
    (await mapObservedOperation(consumer, observed, adapter)).observed
  );
}

export async function mapObservedOperation(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  adapter: CodexControlPlaneAdapter
): Promise<MappedObservation> {
  // Polling, a one-shot observation and answer recovery all converge here.
  // Snapshot the active charge before a lifecycle transition freezes it.
  const { status, reconciliationState } = observed.operation;
  if (status !== "completed" || !consumer.bindingFor(observed).completionRecorded) {
    const terminalAt = TERMINAL_OPERATION_STATUSES.has(status) && reconciliationState?.trustedTerminal
      ? reconciliationState.terminalEventAt
      : undefined;
    await consumer.accrueRuntimeCharge(observed, observed.status, terminalAt);
  }
  switch (observed.operation.status) {
    case "queued":
    case "starting_app_server":
    case "starting_thread":
    case "starting_review":
    case "starting_turn":
    case "accepted":
      if (observed.status.status === "awaiting_input") {
        throw awaitingInputRecoveryInvalid("operation_status_regression");
      }
      return { observed };
    case "started":
    case "running":
    case "first_message_received":
      if (observed.status.status === "awaiting_input") {
        const resumed = await mapAwaitingInputToRunning(consumer, observed);
        return { observed: resumed };
      }
      return { observed };
    case "waiting_for_approval":
      // An approval is observable and interruptible, never a question that
      // Bridge can project or answer on behalf of an operator.
      return { observed };
    case "waiting_for_user_input": {
      if (observed.status.status !== "awaiting_input" && await loadStopIntent(consumer, observed.repoId, observed.runId)) {
        return { observed };
      }
      const mapped = await projectWaitingForUserInput(consumer, observed, adapter);
      return { observed: mapped, stopReason: "awaiting_input" };
    }
    case "failed":
    case "aborted":
    case "orphaned":
    case "unknown_after_app_server_exit":
      {
        const mapped = await mapObservedLifecycle(consumer, observed, "failed", "failed");
        return { observed: mapped, stopReason: "failed" };
      }
    case "interrupted": {
      // The upstream turn was interrupted, so the recorded stop reason decides
      // which terminal the run records. With no intent this stays the
      // historical cancellation mapping.
      const intent = await loadStopIntent(consumer, observed.repoId, observed.runId);
      const statusValue = intent === undefined ? "canceled" : STOP_INTENT_STATUS[intent.reason];
      const mapped = await mapObservedLifecycle(consumer, observed, statusValue, statusValue);
      return { observed: mapped, stopReason: "canceled" };
    }
    case "cancelled":
    case "canceled":
      {
        const mapped = await mapObservedLifecycle(consumer, observed, "canceled", "canceled");
        return { observed: mapped, stopReason: "canceled" };
      }
    case "completed": {
      const recoveringWaiting = observed.status.status === "awaiting_input";
      const reconciled = recoveringWaiting
        ? await mapAwaitingInputToRunning(consumer, observed, false)
        : observed;
      const binding = consumer.bindingFor(reconciled);
      if (binding.completionRecorded) {
        return { observed: reconciled, stopReason: "completed_observed" };
      }
      const timestamp = new Date().toISOString();
      const store = new DelegationRunStore(reconciled.root);
      const completionEvents = (await store.readEvents(reconciled.runId, reconciled.repoId)).filter((event) =>
        event.event_type === "adapter_event"
        && event.summary === controlPlaneStateSummary(reconciled.operation)
      );
      if (completionEvents.length > 1) {
        throw lifecycleEvidenceInvalid("Duplicate completed control-plane observations were recorded.");
      }
      if (completionEvents.length === 1) {
        binding.completionRecorded = true;
        return { observed: reconciled, stopReason: "completed_observed" };
      }
      if (recoveringWaiting) await consumer.refreshOwnedLease(reconciled);
      await store.appendEvent({
        repo_id: reconciled.repoId,
        run_id: reconciled.runId,
        event_type: "adapter_event",
        timestamp,
        summary: controlPlaneStateSummary(reconciled.operation)
      });
      binding.completionRecorded = true;
      return { observed: reconciled, stopReason: "completed_observed" };
    }
    default:
      throw controlPlaneOperationStatusInvalid();
  }
}

async function mapObservedLifecycle(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  statusValue: LifecycleStatusValue,
  eventType: LifecycleEventType
): Promise<SubmittedDelegationRun> {
  const observedMode = observed.run.manifest.schema_version === 3 && observed.run.manifest.result_mode;
  const evidence = observedMode || observed.operation.runner === "pi_rpc"
    ? await terminalEvidence(observed)
    : undefined;
  if (evidence !== undefined) await consumer.refreshOwnedLease(observed);
  const status = await applyLifecycleStatus(
    consumer,
    { ...observed, summary: controlPlaneStateSummary(observed.operation) },
    statusValue,
    eventType,
    evidence
  );
  return status === observed.status ? observed : { ...observed, status };
}

/**
 * The single lifecycle transition writer: one status write at `revision + 1`
 * with its terminal timestamp, exactly one event, and a lease refresh on both
 * sides of the write when the run was parked. A terminal status is never
 * reopened and never earns a second event.
 */
export async function applyLifecycleStatus(
  consumer: ConsumerSession,
  subject: LifecycleSubject,
  statusValue: LifecycleStatusValue,
  eventType: LifecycleEventType,
  evidence?: Awaited<ReturnType<typeof terminalEvidence>>
): Promise<AgentRunnerStatus> {
  const store = new DelegationRunStore(subject.root);
  if (TERMINAL_RUNNER_STATUSES.has(subject.status.status)) return subject.status;
  if (subject.status.status === statusValue) {
    if (subject.status.status === "awaiting_input") await consumer.refreshOwnedLease(subject);
    await store.appendEventIfAbsent({
      repo_id: subject.repoId,
      run_id: subject.runId,
      event_type: eventType
    });
    return subject.status;
  }
  const timestamp = new Date().toISOString();
  if (subject.status.status === "awaiting_input") await consumer.refreshOwnedLease(subject);
  const lifecycle = buildObservedLifecycleStatus(subject.status, statusValue, timestamp);
  const status = await store.writeStatus(evidence === undefined ? lifecycle : {
    ...lifecycle,
    ...evidence.fields,
    warnings: [...new Set([...lifecycle.warnings, ...evidence.warnings])]
  });
  if (subject.status.status === "awaiting_input") await consumer.refreshOwnedLease(subject);
  await store.appendEventIfAbsent({
    repo_id: subject.repoId,
    run_id: subject.runId,
    event_type: eventType,
    timestamp,
    ...(subject.summary === undefined ? {} : { summary: subject.summary })
  });
  return status;
}

export async function mapAwaitingInputToRunning(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  appendResumeEvent = true
): Promise<SubmittedDelegationRun> {
  if (observed.status.status !== "awaiting_input") return observed;
  const { status: external, phase, executionObservation } = observed.operation;
  // A delivered answer and a stored "running" row are not proof of a resume.
  // Keep pre-observation v1 lifecycle compatibility, but never promote a
  // recovery-pending or stale observation, or start charging for parked time.
  if (external !== "completed") {
    const snapshot = publicAgentRunObservation(external, { executionObservation }, consumer.now());
    if (phase === "recovery_pending" || (executionObservation !== undefined && snapshot.executionObservation?.state !== "current")) {
      return observed;
    }
  }
  const timestamp = new Date().toISOString();
  await consumer.refreshOwnedLease(observed);
  // The interval this run spent parked is never charged: moving the attempt's
  // anchor to the resume boundary keeps it out of the next accrual while
  // preserving everything already charged.
  await reanchorAttemptRuntime(
    consumer.attemptsFor(observed.root),
    observed.repoId,
    observed.runId,
    { now: consumer.now() }
  );
  const status = await new DelegationRunStore(observed.root).writeStatus(
    buildRunningStatus(observed.status, timestamp)
  );
  const mapped = { ...observed, status };
  if (appendResumeEvent) {
    await consumer.refreshOwnedLease(mapped);
    await new DelegationRunStore(observed.root).appendEventIfAbsent({
      repo_id: observed.repoId,
      run_id: observed.runId,
      event_type: "thread_resumed",
      timestamp,
      summary: controlPlaneStateSummary(observed.operation)
    });
  }
  return mapped;
}
