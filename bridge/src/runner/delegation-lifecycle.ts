import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { CANCEL_UNRESOLVED_WARNING, CancelIntentStore, type CancelIntentRecord } from "../delegation/cancel-intent-store.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { reanchorAttemptRuntime } from "../delegation/runtime-accounting.js";
import { RepoReaderError } from "../runtime/errors.js";
import { publicAgentRunObservation } from "../services/agent-run-observation.js";
import type { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import { planeTerminalOutcome } from "./control-plane-contracts.js";
import { terminalEvidence } from "./observed-execution.js";
import type { ConsumerSession } from "./delegation-session.js";
import type {
  ClaimedDelegationRun,
  DelegationRunSelectionInput,
  SubmittedDelegationRun,
  DelegationPollStopReason
} from "./delegation-consumer-types.js";
import {
  type TerminalTransition,
  TERMINAL_OPERATION_STATUSES,
  withSubmittedObservation,
  buildObservedLifecycleStatus,
  controlPlaneStateSummary
} from "./delegation-observation.js";
import { projectWaitingForUserInput } from "./delegation-interactions.js";
import { STOP_INTENT_STATUS, guidanceWarning, loadStopIntent } from "./delegation-recovery.js";

type MappedObservation = {
  observed: SubmittedDelegationRun;
  stopReason?: Exclude<DelegationPollStopReason, "poll_not_recommended" | "runtime_budget_exhausted">;
};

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
  return withSubmittedObservation(consumer, input, "cache_status", async (observed, adapter) => {
    const mapped = await mapObservedOperation(consumer, observed, adapter);
    return mapped.stopReason === undefined
      ? mapped.observed
      : { ...mapped.observed, recoveryStopReason: mapped.stopReason };
  });
}

export async function mapObservedOperation(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  adapter: CodexControlPlaneAdapter
): Promise<MappedObservation> {
  // Polling, a one-shot observation and answer recovery all converge here.
  // Snapshot the active charge before a lifecycle transition freezes it.
  const { status, reconciliationState } = observed.operation;
  const terminalAt = TERMINAL_OPERATION_STATUSES.has(status) && reconciliationState?.trustedTerminal
    ? reconciliationState.terminalEventAt
    : undefined;
  await consumer.accrueRuntimeCharge(observed, observed.status, terminalAt);
  switch (status) {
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
    default: {
      if (!TERMINAL_OPERATION_STATUSES.has(status)) throw controlPlaneOperationStatusInvalid();
      const intent = await loadStopIntent(consumer, observed.repoId, observed.runId);
      const outcome = terminalOutcome(observed, intent);
      const evidence = await terminalEvidence(observed, outcome, () => consumer.refreshOwnedLease(observed));
      const guidance = guidanceWarning(observed.operation.nextRecommendedAction);
      if (guidance) evidence.warnings.push(guidance);
      if (intent?.state === "unresolved") evidence.warnings.push(CANCEL_UNRESOLVED_WARNING);
      if (observed.warnings) evidence.warnings.push(...observed.warnings);
      const written = await applyLifecycleStatus(
        consumer, { ...observed, summary: controlPlaneStateSummary(observed.operation) }, outcome, evidence
      );
      return {
        observed: { ...observed, status: written },
        stopReason: outcome === "completed" ? "completed_observed" : outcome
      };
    }
  }
}

// Only the bound status response establishes a turn outcome. Process exit,
// an interrupt acknowledgement, tests and repository changes never do.
function terminalOutcome(observed: SubmittedDelegationRun, intent?: CancelIntentRecord): TerminalTransition {
  const { operation } = observed;
  const interruption = intent && (intent.operation_id === null || intent.operation_id === operation.operationId)
    ? STOP_INTENT_STATUS[intent.reason] : "interrupted";
  return planeTerminalOutcome(operation.status, operation.reconciliationState?.trustedTerminal, interruption);
}

/** One lease-protected status write and event for every terminal transition. */
export async function applyLifecycleStatus(
  consumer: ConsumerSession,
  subject: LifecycleSubject,
  decision: TerminalTransition | { submissionRejection: string },
  evidence?: Awaited<ReturnType<typeof terminalEvidence>>
): Promise<AgentRunnerStatus> {
  const store = new DelegationRunStore(subject.root);
  if (TERMINAL_RUNNER_STATUSES.has(subject.status.status)) return subject.status;
  await consumer.refreshOwnedLease(subject);
  const { existingStatus } = await consumer.readSelectedStatus(subject, false);
  if (!existingStatus || existingStatus.revision !== subject.status.revision || existingStatus.status !== subject.status.status) {
    throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Runner status changed during terminal observation.");
  }
  const publish = async (outcome: TerminalTransition, summary?: string) => {
    const lifecycle = buildObservedLifecycleStatus(subject.status, outcome, consumer.now().toISOString());
    const status = await store.writeStatus(evidence === undefined ? lifecycle : {
      ...lifecycle,
      ...evidence.fields,
      warnings: [...new Set([...lifecycle.warnings, ...evidence.warnings])]
    });
    return { status, outcome, summary };
  };
  // Only a conclusive rejection can be superseded by a local stop. A bound
  // operation's observed terminal remains authoritative.
  const intents = new CancelIntentStore(subject.root);
  const { status, outcome, summary } = typeof decision === "string"
    ? await publish(decision, subject.summary)
    : await intents.withSubmissionDecision(subject.runId, async () => {
      const intent = await intents.read(subject.repoId, subject.runId);
      return intent ? publish(STOP_INTENT_STATUS[intent.reason]) : publish("failed", decision.submissionRejection);
    });
  await consumer.refreshOwnedLease(subject);
  await store.appendEventIfAbsent({
    repo_id: subject.repoId,
    run_id: subject.runId,
    event_type: outcome,
    timestamp: status.updated_at,
    ...(summary === undefined ? {} : { summary })
  });
  return status;
}

export async function mapAwaitingInputToRunning(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun
): Promise<SubmittedDelegationRun> {
  if (observed.status.status !== "awaiting_input") return observed;
  const { status: external, phase, executionObservation } = observed.operation;
  // A delivered answer and a stored "running" row are not proof of a resume.
  // Keep pre-observation v1 lifecycle compatibility, but never promote a
  // recovery-pending or stale observation, or start charging for parked time.
  const snapshot = publicAgentRunObservation(external, { executionObservation }, consumer.now());
  if (phase === "recovery_pending" || (executionObservation !== undefined && snapshot.executionObservation?.state !== "current")) {
    return observed;
  }
  const resumedAt = consumer.now();
  const timestamp = resumedAt.toISOString();
  await consumer.refreshOwnedLease(observed);
  // The interval this run spent parked is never charged: moving the attempt's
  // anchor to the resume boundary keeps it out of the next accrual while
  // preserving everything already charged.
  await reanchorAttemptRuntime(
    consumer.attemptsFor(observed.root),
    observed.repoId,
    observed.runId,
    { now: resumedAt }
  );
  const store = new DelegationRunStore(observed.root);
  const status = await store.writeStatus(
    buildObservedLifecycleStatus(observed.status, "running", timestamp)
  );
  const mapped = { ...observed, status };
  await consumer.refreshOwnedLease(mapped);
  await store.appendEventIfAbsent({
    repo_id: observed.repoId,
    run_id: observed.runId,
    event_type: "thread_resumed",
    timestamp,
    summary: controlPlaneStateSummary(observed.operation)
  });
  return mapped;
}
