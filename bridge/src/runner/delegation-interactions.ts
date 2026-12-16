import type { AgentRunnerControlPlaneProjection, AgentRunnerSession } from "../delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationInteractionStore } from "../delegation/interaction-store.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { reanchorAttemptRuntime } from "../delegation/runtime-accounting.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import type {
  ControlPlaneOperation,
  ControlPlanePendingInteraction,
  ControlPlanePendingInteractionStatus,
  ControlPlanePendingInteractions
} from "./control-plane-contracts.js";
import {
  validatePendingInteractions,
  stableInteractionKey,
  type PendingInteractionRejectionReason,
  type ValidatedPendingInteraction
} from "./pending-interaction-observation.js";
import { normalizePendingInteractionProjection } from "./question-artifact-projection.js";
import type { ConsumerSession } from "./delegation-session.js";
import type { SubmittedDelegationRun, PendingInteractionsObservation } from "./delegation-consumer-types.js";
import { buildObservedLifecycleStatus, lifecycleEvidenceInvalid } from "./delegation-observation.js";

export function answerDeliveryInvalid(reason: string): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Answer delivery metadata is malformed or does not match the selected interaction.",
    { diagnostics: { category: "answer_delivery", reason } }
  );
}

function pendingInteractionObservationInvalid(reason: PendingInteractionRejectionReason): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a pending interaction that cannot be bound to the selected run.",
    { diagnostics: { category: "pending_interaction", reason } }
  );
}

export function pendingInteractionProjectionInvalid(reason: string): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex user-input interaction cannot be projected into the Delegation interaction artifacts.",
    { diagnostics: { category: "question_projection", reason } }
  );
}

function isMalformedPendingInteractionResponse(error: unknown): boolean {
  return error instanceof RepoReaderError
    && error.code === "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
    && error.diagnostics.category === "schema"
    && error.diagnostics.tool === "codex_list_pending_interactions";
}

function stablePendingInteractionOrder(
  left: ValidatedPendingInteraction,
  right: ValidatedPendingInteraction
): number {
  return stableInteractionKey(left.identity).localeCompare(stableInteractionKey(right.identity));
}

function sameInteractionProjectionBinding(
  projection: AgentRunnerControlPlaneProjection,
  interaction: ValidatedPendingInteraction
): boolean {
  return projection.operation_id === interaction.identity.operationId
    && projection.thread_id === interaction.identity.threadId
    && projection.turn_id === interaction.identity.turnId
    && projection.interaction_id === interaction.identity.interactionId
    && projection.interaction_type === interaction.interactionType;
}

function sameProjection(
  left: AgentRunnerControlPlaneProjection,
  right: AgentRunnerControlPlaneProjection
): boolean {
  return left.operation_id === right.operation_id
    && left.thread_id === right.thread_id
    && left.turn_id === right.turn_id
    && left.interaction_id === right.interaction_id
    && left.interaction_type === right.interaction_type
    && left.turn_index === right.turn_index
    && left.created_at === right.created_at
    && JSON.stringify(left.questions) === JSON.stringify(right.questions);
}

function assertProjectionSessionCompatibility(
  session: AgentRunnerSession | undefined,
  projection: AgentRunnerControlPlaneProjection
): void {
  if (session === undefined) return;
  if (session.provider !== "codex_app_server") {
    throw pendingInteractionProjectionInvalid("session_binding_conflict");
  }
  if (session.turn_index > projection.turn_index) {
    throw pendingInteractionProjectionInvalid("session_round_conflict");
  }
  if (session.turn_index === projection.turn_index && session.thread_id !== projection.thread_id) {
    throw pendingInteractionProjectionInvalid("session_binding_conflict");
  }
}

export async function projectWaitingForUserInput(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  adapter: CodexControlPlaneAdapter
): Promise<SubmittedDelegationRun> {
  if (observed.operation.runner === "pi_rpc" || observed.operation.status === "waiting_for_approval") {
    throw pendingInteractionProjectionInvalid("unsupported_type");
  }
  const validation = await readValidatedPendingInteractions(adapter, observed.operation);
  const supported = validation.interactions
    .filter((interaction) => interaction.interactionType === "user_input")
    .sort(stablePendingInteractionOrder);
  const interactionStore = new DelegationInteractionStore(observed.root);
  const state = await new ControlPlaneStateStore(observed.root).read(observed.repoId, observed.runId);
  const previous = state?.projection;
  const existingSession = await interactionStore.readSession(observed.repoId, observed.runId);
  if (previous !== undefined) {
    const previousCandidate = supported.find((candidate) =>
      sameInteractionProjectionBinding(previous, candidate)
    );
    if (previousCandidate !== undefined) {
      return projectInteraction(consumer, observed, previousCandidate);
    }
    const resumed = observed.status.status === "running"
      && await hasResumeEvidence(observed, previous.turn_index);
    const consumedPreviousReply = await hasConsumedReplyEvidence(observed, previous.turn_index);
    const reconciled = resumed || consumedPreviousReply;
    if (!reconciled) {
      const resolvedStatus = await readResolvedProjectedInteractionStatus(
        adapter,
        observed.operation,
        previous
      );
      if (resolvedStatus !== undefined) {
        throw pendingInteractionProjectionInvalid(
          resolvedStatus === "answered"
            ? "interaction_answered_requires_answer_reconciliation"
            : `interaction_${resolvedStatus}`
        );
      }
      throw pendingInteractionProjectionInvalid("projection_binding_missing");
    }
    if (supported.length === 0) return observed;
    return projectInteraction(consumer, observed, supported[0]!, previous.turn_index + 1);
  }
  if (existingSession !== undefined && existingSession.turn_index > 0) {
    throw pendingInteractionProjectionInvalid("projection_binding_missing");
  }
  if (supported.length === 0) {
    throw pendingInteractionProjectionInvalid(
      validation.interactions.length === 0 ? "missing_user_input" : "unsupported_type"
    );
  }
  return projectInteraction(consumer, observed, supported[0]!);
}

export async function readValidatedPendingInteractions(
  adapter: CodexControlPlaneAdapter,
  operation: ControlPlaneOperation
): Promise<PendingInteractionsObservation> {
  let pending;
  try {
    pending = await adapter.listPendingInteractions(operation.operationId);
  } catch (error) {
    if (isMalformedPendingInteractionResponse(error)) {
      throw pendingInteractionObservationInvalid("malformed");
    }
    throw error;
  }

  const validation = validatePendingInteractions({ operation, pending });
  const rejection = validation.rejections.find(({ disposition }) => disposition !== "unrelated");
  if (rejection !== undefined) {
    throw pendingInteractionObservationInvalid(rejection.disposition);
  }
  if (validation.operationId === undefined) {
    throw pendingInteractionObservationInvalid("malformed");
  }
  return {
    operationId: validation.operationId,
    ...(validation.threadId === undefined ? {} : { threadId: validation.threadId }),
    ...(validation.turnId === undefined ? {} : { turnId: validation.turnId }),
    interactions: validation.valid,
    ignoredUnrelatedCount: validation.rejections.filter(({ disposition }) => disposition === "unrelated").length
  };
}

async function readResolvedProjectedInteractionStatus(
  adapter: CodexControlPlaneAdapter,
  operation: ControlPlaneOperation,
  projection: AgentRunnerControlPlaneProjection
): Promise<Exclude<ControlPlanePendingInteractionStatus, "pending"> | undefined> {
  const statuses: Array<Exclude<ControlPlanePendingInteractionStatus, "pending">> = [
    "answered",
    "auto_declined",
    "expired",
    "failed",
    "orphaned_after_app_server_exit"
  ];
  for (const status of statuses) {
    const interaction = await readAnswerDeliveryInteraction(adapter, operation, projection, status);
    if (interaction !== undefined) return status;
  }
  return undefined;
}

async function projectInteraction(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  interaction: ValidatedPendingInteraction,
  requestedTurnIndex = 1
): Promise<SubmittedDelegationRun> {
  const stateStore = new ControlPlaneStateStore(observed.root);
  const interactionStore = new DelegationInteractionStore(observed.root);
  const state = await stateStore.read(observed.repoId, observed.runId);
  if (state === undefined || state.operation_id === null) {
    throw pendingInteractionProjectionInvalid("binding_missing");
  }
  const previous = state.projection;
  const sameBinding = previous !== undefined && sameInteractionProjectionBinding(previous, interaction);
  const existingSession = await interactionStore.readSession(observed.repoId, observed.runId);

  const advancing = previous !== undefined
    && !sameBinding
    && requestedTurnIndex === previous.turn_index + 1;
  if (previous !== undefined && !sameBinding && !advancing) {
    throw pendingInteractionProjectionInvalid("projection_binding_missing");
  }
  if (previous === undefined && existingSession !== undefined) {
    if (existingSession.turn_index > 0) {
      throw pendingInteractionProjectionInvalid("projection_binding_missing");
    }
  }

  const localTurnIndex = sameBinding ? previous!.turn_index : requestedTurnIndex;

  const createdAt = sameBinding ? previous!.created_at : new Date().toISOString();
  const normalized = normalizePendingInteractionProjection({
    repo_id: observed.repoId,
    run_id: observed.runId,
    turn_index: localTurnIndex,
    created_at: createdAt,
    interaction
  });
  if (sameBinding && !sameProjection(previous!, normalized.projection)) {
    throw pendingInteractionProjectionInvalid("projection_changed");
  }

  const persistedQuestion = await interactionStore.readQuestion(
    observed.repoId,
    observed.runId,
    localTurnIndex
  );
  if (persistedQuestion !== undefined && JSON.stringify(persistedQuestion.question) !== JSON.stringify(normalized.question)) {
    throw pendingInteractionProjectionInvalid("question_conflict");
  }
  if (previous === undefined && persistedQuestion !== undefined) {
    throw pendingInteractionProjectionInvalid("projection_binding_missing");
  }
  assertProjectionSessionCompatibility(existingSession, normalized.projection);
  await assertProjectedInputEventState(observed, normalized.projection);

  if (!sameBinding) {
    await consumer.refreshOwnedLease(observed);
    await stateStore.update({
      repo_id: observed.repoId,
      run_id: observed.runId,
      projection: normalized.projection
    });
  }

  if (persistedQuestion === undefined) {
    await consumer.refreshOwnedLease(observed);
    await interactionStore.writeQuestion({
      ...normalized.question,
      created_at: createdAt
    });
  }

  await ensureProjectionSession(
    consumer,
    observed,
    interactionStore,
    existingSession,
    normalized.projection
  );

  let mapped = observed;
  if (observed.status.status !== "awaiting_input") {
    await consumer.refreshOwnedLease(observed);
    const status = await new DelegationRunStore(observed.root).writeStatus(
      buildObservedLifecycleStatus(observed.status, "awaiting_input", new Date().toISOString())
    );
    mapped = { ...observed, status };
  }
  await appendProjectedInputEvent(consumer, mapped, normalized.projection, createdAt);
  return mapped;
}

export async function readAnswerDeliveryInteraction(
  adapter: CodexControlPlaneAdapter,
  operation: ControlPlaneOperation,
  projection: AgentRunnerControlPlaneProjection,
  status: ControlPlanePendingInteractionStatus
): Promise<ControlPlanePendingInteraction | undefined> {
  let listed: ControlPlanePendingInteractions;
  try {
    listed = await adapter.listPendingInteractions(operation.operationId, status);
  } catch (error) {
    if (isMalformedPendingInteractionResponse(error)) {
      throw answerDeliveryInvalid("malformed_interaction_observation");
    }
    throw error;
  }
  if (
    listed.operationId !== operation.operationId
    || listed.threadId !== projection.thread_id
    || listed.turnId !== projection.turn_id
    || listed.returnedCount !== listed.interactions.length
  ) {
    throw answerDeliveryInvalid("interaction_identity_mismatch");
  }
  const matches = listed.interactions.filter(
    (interaction) => interaction.interactionId === projection.interaction_id
  );
  if (matches.length > 1) {
    throw answerDeliveryInvalid("duplicate_interaction");
  }
  const match = matches[0];
  if (match === undefined) return undefined;
  if (
    match.status !== status
    || match.terminal !== (status !== "pending")
    || match.operationId !== undefined && match.operationId !== operation.operationId
    || match.kind !== "user_input"
    || match.threadId !== projection.thread_id
    || match.turnId !== projection.turn_id
  ) {
    throw answerDeliveryInvalid("interaction_identity_mismatch");
  }
  return match;
}

export async function projectNextPendingInteraction(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  adapter: CodexControlPlaneAdapter,
  previousInteractionId: string,
  previousTurnIndex: number
): Promise<SubmittedDelegationRun | undefined> {
  const validation = await readValidatedPendingInteractions(adapter, observed.operation);
  const supported = validation.interactions
    .filter((interaction) =>
      interaction.interactionType === "user_input"
      && interaction.interactionId !== previousInteractionId
    )
    .sort(stablePendingInteractionOrder);
  if (supported.length === 0) {
    if (validation.interactions.some(({ interactionType, interactionId }) =>
      interactionId !== previousInteractionId && interactionType !== "user_input"
    )) {
      throw pendingInteractionProjectionInvalid("unsupported_type");
    }
    return undefined;
  }
  return projectInteraction(consumer, observed, supported[0]!, previousTurnIndex + 1);
}

async function ensureProjectionSession(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  interactionStore: DelegationInteractionStore,
  existing: AgentRunnerSession | undefined,
  projection: AgentRunnerControlPlaneProjection
): Promise<AgentRunnerSession> {
  if (existing !== undefined) {
    if (existing.turn_index === projection.turn_index) {
      return existing;
    }
  }

  const warnings: string[] = [];
  const runtime = await consumer.runtimeReaderFor(observed.root).read(
    observed.run,
    observed.status,
    warnings
  );
  const input = {
    repo_id: observed.repoId,
    run_id: observed.runId,
    provider: "codex_app_server" as const,
    thread_id: projection.thread_id,
    turn_index: projection.turn_index,
    // The durable checkpoint never records more than the effective budget:
    // a conservative offline charge keeps the run exhausted, not over-booked.
    active_runtime_ms: runtime.effective_max_runtime_ms === null
      ? runtime.active_runtime_ms
      : Math.min(runtime.active_runtime_ms, runtime.effective_max_runtime_ms),
    last_consumed_reply_turn_index: existing?.last_consumed_reply_turn_index ?? null,
    created_at: existing?.created_at ?? projection.created_at,
    ...(existing?.max_runtime_ms === undefined
      ? observed.run.runner.max_runtime_ms === undefined
        ? {}
        : { max_runtime_ms: observed.run.runner.max_runtime_ms }
      : { max_runtime_ms: existing.max_runtime_ms })
  };
  await consumer.refreshOwnedLease(observed);
  const written = await interactionStore.writeSession(input);
  // The checkpoint now carries the attempt's charge. Reset the attempt's
  // accumulator at the same boundary so the interval is never counted in both
  // places, and anchor it here so the parked interval stays uncharged.
  await reanchorAttemptRuntime(consumer.attemptsFor(observed.root), observed.repoId, observed.runId, {
    now: consumer.now(),
    absorbed: true
  });
  return written;
}

async function appendProjectedInputEvent(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  projection: AgentRunnerControlPlaneProjection,
  timestamp: string
): Promise<void> {
  const summary = `awaiting_input turn ${projection.turn_index}`;
  const store = new DelegationRunStore(observed.root);
  const events = await store.readEvents(observed.runId, observed.repoId);
  const matching = events.filter((event) => event.event_type === "input_requested" && event.summary === summary);
  if (matching.length > 1) {
    throw lifecycleEvidenceInvalid("Duplicate input_requested lifecycle evidence was recorded.");
  }
  if (matching.length === 1) return;
  await consumer.refreshOwnedLease(observed);
  await store.appendEvent({
    repo_id: observed.repoId,
    run_id: observed.runId,
    event_type: "input_requested",
    timestamp,
    summary
  });
}

async function hasResumeEvidence(
  observed: SubmittedDelegationRun,
  turnIndex: number
): Promise<boolean> {
  const events = await new DelegationRunStore(observed.root).readEvents(observed.runId, observed.repoId);
  const requestedSummary = `awaiting_input turn ${turnIndex}`;
  let requestIndex = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.event_type === "input_requested" && event.summary === requestedSummary) requestIndex = index;
  }
  return requestIndex >= 0
    && events.slice(requestIndex + 1).some((event) => event.event_type === "thread_resumed");
}

async function hasConsumedReplyEvidence(
  observed: SubmittedDelegationRun,
  turnIndex: number
): Promise<boolean> {
  const session = await new DelegationInteractionStore(observed.root).readSession(
    observed.repoId,
    observed.runId
  );
  return session?.turn_index === turnIndex
    && session.last_consumed_reply_turn_index === turnIndex;
}

async function assertProjectedInputEventState(
  observed: SubmittedDelegationRun,
  projection: AgentRunnerControlPlaneProjection
): Promise<void> {
  const summary = `awaiting_input turn ${projection.turn_index}`;
  const events = await new DelegationRunStore(observed.root).readEvents(observed.runId, observed.repoId);
  const matching = events.filter((event) => event.event_type === "input_requested" && event.summary === summary);
  if (matching.length > 1) {
    throw lifecycleEvidenceInvalid("Duplicate input_requested lifecycle evidence was recorded.");
  }
}
