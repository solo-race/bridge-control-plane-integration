import { isDeepStrictEqual } from "node:util";
import { publicQuestions } from "./question-artifact-projection.js";
import type {
  AgentRunnerControlPlaneProjection,
  AgentInteractionQuestion,
  AgentInteractionReply
} from "../delegation/artifact-contracts.js";
import { AnswerDeliveryStore, type AnswerDeliveryRecord } from "../delegation/answer-delivery-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationInteractionStore } from "../delegation/interaction-store.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { isControlPlaneError, RepoReaderError } from "../runtime/errors.js";
import type { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import type {
  ControlPlaneAnswerAcknowledgement,
  ControlPlaneOperation,
  ControlPlanePendingInteraction
} from "./control-plane-contracts.js";
import { type ConsumerSession, assertStatusBinding } from "./delegation-session.js";
import type {
  DelegationRunSelectionInput,
  EligibleDelegationRun,
  SubmittedDelegationRun
} from "./delegation-consumer-types.js";
import {
  TERMINAL_OPERATION_STATUSES,
  buildSubmittedObservation,
  connectHealthyAdapter,
  lifecycleEventIndex,
  observeSubmitted,
  withSubmittedObservation
} from "./delegation-observation.js";
import {
  answerDeliveryInvalid,
  readAnswerDeliveryInteraction,
  projectNextPendingInteraction
} from "./delegation-interactions.js";
import { observeAndMapSubmitted, mapAwaitingInputToRunning, mapObservedOperation } from "./delegation-lifecycle.js";
import { loadStopIntent, recordLastFailure } from "./delegation-recovery.js";

type AnswerDeliveryEvidence =
  | "answered_exact"
  | "answered_conflict"
  | "answered_unverifiable"
  | "pending"
  | "receipt_pending"
  | "missing"
  | "auto_declined"
  | "expired"
  | "failed"
  | "orphaned_after_app_server_exit";

function validateReplyTarget(
  question: AgentInteractionQuestion,
  questionSha256: string,
  reply: AgentInteractionReply,
  projection: AgentRunnerControlPlaneProjection
): Record<string, string> {
  if (reply.question_sha256 !== questionSha256) {
    throw new RepoReaderError(
      "RUNNER_REPLY_STALE",
      "The expected question binding is stale or does not match the current question."
    );
  }

  if (!isDeepStrictEqual(question.questions, publicQuestions(projection.questions))) {
    throw answerDeliveryInvalid("question_projection_conflict");
  }

  const byId = new Map(reply.answers.map(({ question_id, answer }) => [question_id, answer]));
  if (byId.size !== reply.answers.length || byId.size !== projection.questions.length
    || projection.questions.some(({ question_id }) => !byId.has(question_id))) {
    throw new RepoReaderError(
      "RUNNER_REPLY_STALE",
      "Answers must match every current question_id exactly once."
    );
  }
  return Object.fromEntries(projection.questions.map(({ question_id, upstream_question_id }) =>
    [upstream_question_id, byId.get(question_id)!]
  ));
}

function sameAnswerDeliveryTarget(
  delivery: AnswerDeliveryRecord,
  projection: AgentRunnerControlPlaneProjection,
  questionSha256: string,
  turnIndex: number
): boolean {
  return delivery.turn_index === turnIndex
    && delivery.question_sha256 === questionSha256
    && delivery.operation_id === projection.operation_id
    && delivery.thread_id === projection.thread_id
    && delivery.turn_id === projection.turn_id
    && delivery.interaction_id === projection.interaction_id;
}

function assertAnswerAcknowledgement(
  response: ControlPlaneAnswerAcknowledgement,
  projection: AgentRunnerControlPlaneProjection,
  expectedAnswers: Record<string, string>
): void {
  const interaction = response.interaction;
  if (
    interaction.status !== "answered"
    || !interaction.terminal
    || interaction.kind !== "user_input"
    || interaction.operationId !== undefined && interaction.operationId !== projection.operation_id
    || interaction.interactionId !== projection.interaction_id
    || interaction.threadId !== projection.thread_id
    || interaction.turnId !== projection.turn_id
  ) {
    throw answerDeliveryInvalid("acknowledgement_identity_mismatch");
  }
  if (response.responseRedacted !== false || response.response === undefined || interaction.responseRedacted === true) {
    throw answerDeliveryInvalid("acknowledgement_response_unverifiable");
  }
  if (!exactUserInputResponseMatches(response.response, expectedAnswers)
    || interaction.response !== undefined && !exactUserInputResponseMatches(interaction.response, expectedAnswers)) {
    throw answerDeliveryInvalid("acknowledgement_response_conflict");
  }
}

function classifyAnsweredInteraction(
  interaction: ControlPlanePendingInteraction,
  expectedAnswers: Record<string, string>
): AnswerDeliveryEvidence {
  if (interaction.responseRedacted !== false || interaction.response === undefined) {
    return "answered_unverifiable";
  }
  return exactUserInputResponseMatches(interaction.response, expectedAnswers)
    ? "answered_exact"
    : "answered_conflict";
}

function exactUserInputResponseMatches(
  response: unknown,
  expectedAnswers: Record<string, string>
): boolean {
  const answers = Object.fromEntries(Object.entries(expectedAnswers).map(([id, answer]) =>
    [id, { answers: [answer] }]
  ));
  return isDeepStrictEqual(response, { answers });
}

function answerEvidenceDiagnostic(evidence: AnswerDeliveryEvidence): string {
  switch (evidence) {
    case "answered_conflict":
      return "answered_response_conflict";
    case "answered_unverifiable":
      return "answered_response_unverifiable";
    case "auto_declined":
    case "expired":
    case "failed":
    case "orphaned_after_app_server_exit":
      return `interaction_${evidence}`;
    default:
      return "answer_delivery_unresolved";
  }
}

function isResumedExecutionStatus(status: ControlPlaneOperation["status"]): boolean {
  return status === "started" || status === "running" || status === "first_message_received";
}

function answerDeliveryUncertain(reason?: string): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_CALL_FAILED",
    "Answer delivery could not be authoritatively reconciled.",
    {
      retryable: false,
      diagnostics: {
        category: "answer_delivery_unresolved",
        ...(reason === undefined ? {} : { reason })
      }
    }
  );
}

export async function hasPendingAnswerRecovery(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun
): Promise<boolean> {
  const interactionStore = new DelegationInteractionStore(selected.root);
  const session = await interactionStore.readSession(selected.repoId, selected.runId);
  if (session === undefined || session.turn_index < 1) return false;

  const delivery = await new AnswerDeliveryStore(selected.root).read(selected.repoId, selected.runId);
  let hasRecovery = false;
  if (delivery !== undefined) {
    hasRecovery = delivery.state !== "consumed"
      || (
      delivery.turn_index === session.turn_index
      && session.last_consumed_reply_turn_index !== session.turn_index
      );
  }

  if (!hasRecovery && session.last_consumed_reply_turn_index !== session.turn_index) {
    hasRecovery = await interactionStore.readReply(
      selected.repoId,
      selected.runId,
      session.turn_index
    ) !== undefined;
  }
  if (!hasRecovery) return false;

  return withSubmittedObservation(consumer, selected, "cache_status", async ({ operation }) =>
    !TERMINAL_OPERATION_STATUSES.has(operation.status)
  );
}

/**
 * Consume the immutable public reply for the currently projected question.
 * The private delivery checkpoint is written before the upstream call and
 * is only advanced after the upstream reports the exact interaction as
 * answered. No answer text is copied into runner metadata.
 */
export async function consumePendingReply(
  consumer: ConsumerSession,
  input: DelegationRunSelectionInput,
  fallback?: SubmittedDelegationRun
): Promise<SubmittedDelegationRun> {
  if (fallback && fallback.recoveryStopReason && TERMINAL_OPERATION_STATUSES.has(fallback.operation.status)) return fallback;
  // A recorded stop intent outranks the answer round trip for this run: no
  // answer intent artifact is created and no answer is delivered. The run
  // falls through to observation so the stop can still be delivered and
  // observed to terminal.
  if (await loadStopIntent(consumer, input.repoId, input.runId) !== undefined) {
    return fallback ?? await observeAndMapSubmitted(consumer, input);
  }
  const context = await consumer.resolveSubmittedObservation(input, "cache_status");
  const interactionStore = new DelegationInteractionStore(context.selected.root, consumer.now);
  const deliveryStore = new AnswerDeliveryStore(context.selected.root);
  const session = await interactionStore.readSession(context.selected.repoId, context.selected.runId);
  let delivery = await deliveryStore.read(context.selected.repoId, context.selected.runId);

  if (session === undefined || session.turn_index < 1) {
    if (delivery !== undefined && delivery.state !== "consumed") {
      throw answerDeliveryInvalid("session_missing");
    }
    return fallback ?? observeSubmitted(consumer, input);
  }
  if (delivery !== undefined
    && session.turn_index < delivery.turn_index
    || delivery !== undefined
      && session.turn_index > delivery.turn_index
      && delivery.state !== "consumed") {
    throw answerDeliveryInvalid("session_round_conflict");
  }

  if (delivery === undefined && context.status.status !== "awaiting_input") {
    return fallback ?? observeSubmitted(consumer, input);
  }

  const turnIndex = session.turn_index;
  const [question, reply] = await Promise.all([
    interactionStore.readQuestion(context.selected.repoId, context.selected.runId, turnIndex),
    interactionStore.readReply(context.selected.repoId, context.selected.runId, turnIndex)
  ]);
  if (reply === undefined) {
    if (
      delivery === undefined
      || delivery.state === "consumed" && turnIndex > delivery.turn_index
    ) return fallback ?? observeSubmitted(consumer, input);
    throw answerDeliveryInvalid("reply_missing");
  }
  if (question === undefined) {
    throw answerDeliveryInvalid("question_missing");
  }
  const projection = await readBoundProjection(context.selected);
  if (projection.turn_index !== turnIndex || projection.thread_id !== session.thread_id) {
    throw answerDeliveryInvalid("session_binding_conflict");
  }
  const answers = validateReplyTarget(question.question, question.sha256, reply, projection);

  if (delivery === undefined || !sameAnswerDeliveryTarget(delivery, projection, question.sha256, turnIndex)) {
    if (delivery !== undefined && (delivery.state !== "consumed" || turnIndex !== delivery.turn_index + 1)) {
      throw answerDeliveryInvalid("delivery_target_conflict");
    }
    await consumer.refreshOwnedLease(context.selected);
    delivery = await deliveryStore.createIntent({
      repo_id: context.selected.repoId,
      run_id: context.selected.runId,
      turn_index: turnIndex,
      question_sha256: question.sha256,
      operation_id: projection.operation_id,
      thread_id: projection.thread_id,
      turn_id: projection.turn_id,
      interaction_id: projection.interaction_id
    });
  }
  if (delivery.state === "uncertain") {
    throw answerDeliveryUncertain(delivery.diagnostic);
  }

  const adapter = consumer.createAdapter(context);
  try {
    await connectHealthyAdapter(adapter);
    let operation = await consumer.readAndCacheOperation(adapter, context);
    let observed = buildSubmittedObservation(context.selected, context.status, operation);

    if (delivery.state === "intent") {
      const evidence = await observeAnswerDeliveryEvidence(
        adapter,
        operation,
        projection,
        answers
      );
      if (evidence === "receipt_pending") throw answerReceiptPending();
      if (evidence !== "answered_exact") {
        if (evidence !== "pending" && evidence !== "missing") {
          return await markAnswerDeliveryUncertain(consumer, deliveryStore, answerEvidenceDiagnostic(evidence), observed);
        }
        if (operation.status === "waiting_for_approval") {
          return await markAnswerDeliveryUncertain(consumer, deliveryStore, "unsupported_type", observed);
        }
        if (delivery.worker_command_id === undefined && (operation.status !== "waiting_for_user_input" || evidence !== "pending")) {
          return await markAnswerDeliveryUncertain(
            consumer,
            deliveryStore,
            operation.status === "waiting_for_user_input" ? "interaction_not_found" : "interaction_not_pending",
            observed
          );
        }
        await deliverAnswer(consumer, adapter, operation, projection, answers, deliveryStore, delivery, observed);
      }
      await consumer.refreshOwnedLease(observed);
      await deliveryStore.acknowledge(observed.repoId, observed.runId);
    }

    // The durable acknowledgement prevents redelivery even if the next read
    // fails. Report that failure instead of republishing the pre-answer state.
    operation = await consumer.readAndCacheOperation(adapter, context);
    observed = buildSubmittedObservation(context.selected, context.status, operation);

    const consumed = await persistConsumedReply(
      consumer,
      observed,
      interactionStore,
      deliveryStore,
      turnIndex
    );
    if (operation.status === "waiting_for_user_input") {
      const next = await projectNextPendingInteraction(
        consumer,
        consumed,
        adapter,
        projection.interaction_id,
        turnIndex
      );
      if (next !== undefined) return next;
    }
    if (isResumedExecutionStatus(operation.status) || TERMINAL_OPERATION_STATUSES.has(operation.status)) {
      const mapped = await mapObservedOperation(consumer, consumed, adapter);
      return mapped.stopReason === undefined
        ? mapped.observed
        : { ...mapped.observed, recoveryStopReason: mapped.stopReason };
    }
    return consumed;
  } finally {
    await adapter.close();
  }
}

async function readBoundProjection(
  selected: EligibleDelegationRun
): Promise<AgentRunnerControlPlaneProjection> {
  const state = await new ControlPlaneStateStore(selected.root).read(selected.repoId, selected.runId);
  if (!state?.projection) {
    throw answerDeliveryInvalid("projection_binding_missing");
  }
  return state.projection;
}

async function observeAnswerDeliveryEvidence(
  adapter: CodexControlPlaneAdapter,
  operation: ControlPlaneOperation,
  projection: AgentRunnerControlPlaneProjection,
  expectedAnswers: Record<string, string>
): Promise<AnswerDeliveryEvidence> {
  const answered = await readAnswerDeliveryInteraction(adapter, operation, projection, "answered");
  if (answered !== undefined) {
    return classifyAnsweredInteraction(answered, expectedAnswers);
  }
  const pending = await readAnswerDeliveryInteraction(adapter, operation, projection, "pending");
  if (pending !== undefined) return "pending";
  // The all-status view includes delivered answers awaiting persistence.
  // The receipt can also have committed since the first filtered lookup.
  const current = await readAnswerDeliveryInteraction(adapter, operation, projection, null);
  if (!current) return "missing";
  return current.status === "answered" ? classifyAnsweredInteraction(current, expectedAnswers) : current.status;
}

function answerReceiptPending(): RepoReaderError {
  return new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", "The delivered answer is awaiting reconciliation.", {
    retryable: true, diagnostics: { category: "answer_receipt_pending", tool: "codex_list_pending_interactions" }
  });
}

async function deliverAnswer(
  consumer: ConsumerSession,
  adapter: CodexControlPlaneAdapter,
  operation: ControlPlaneOperation,
  projection: AgentRunnerControlPlaneProjection,
  answers: Record<string, string>,
  deliveryStore: AnswerDeliveryStore,
  delivery: AnswerDeliveryRecord,
  observed: SubmittedDelegationRun
): Promise<void> {
  const answer = {
    kind: "user_input" as const,
    interactionId: projection.interaction_id,
    answers
  };
  await consumer.refreshOwnedLease(observed);
  let commandId = delivery.worker_command_id;
  try {
    const response = commandId !== undefined
      ? await adapter.waitForAnswerCommand(commandId)
      : await adapter.answerInteraction(answer, async (id) => {
        await consumer.refreshOwnedLease(observed);
        await deliveryStore.recordCommand(delivery, id);
        commandId = id;
      });
    assertAnswerAcknowledgement(response, projection, answers);
    return;
  } catch (error) {
    // A local failure after dispatch must not cause a second submission.
    // Preserve the uncertain checkpoint and surface the actual fault.
    if (!isControlPlaneError(error)) {
      return markAnswerDeliveryUncertain(consumer, deliveryStore, "answer_dispatch_failed", observed, error);
    }
    // A checkpointed command can be polled again, even after a transport
    // outage. Keep the intent instead of poisoning a still-pending delivery.
    if (commandId !== undefined && error.retryable) throw error;
    // A schema-valid acknowledgement can still identify the wrong answer.
    await recordLastFailure(consumer, observed, {
      tool: commandId === undefined ? "codex_answer_pending_interaction" : "codex_get_worker_command_status",
      ...error.diagnostics
    });
  }

  // The acknowledgement may have been lost after the upstream answer was
  // committed. Inspect the exact interaction, never submit the answer again.
  let evidence: AnswerDeliveryEvidence;
  try {
    await connectHealthyAdapter(adapter);
    evidence = await observeAnswerDeliveryEvidence(adapter, operation, projection, answers);
  } catch (error) {
    if (isControlPlaneError(error)) await recordLastFailure(consumer, observed, error.diagnostics);
    return markAnswerDeliveryUncertain(
      consumer, deliveryStore, "answer_delivery_unresolved", observed, isControlPlaneError(error) ? undefined : error
    );
  }
  if (evidence === "answered_exact") return;
  if (evidence === "receipt_pending") throw answerReceiptPending();
  await markAnswerDeliveryUncertain(
    consumer,
    deliveryStore,
    evidence === "pending" ? "answer_acknowledgement_invalid" : answerEvidenceDiagnostic(evidence),
    observed
  );
}

async function markAnswerDeliveryUncertain(
  consumer: ConsumerSession,
  deliveryStore: AnswerDeliveryStore,
  reason: string,
  observed: SubmittedDelegationRun,
  cause?: unknown
): Promise<never> {
  await consumer.refreshOwnedLease(observed);
  await deliveryStore.markUncertain(observed.repoId, observed.runId, reason);
  throw cause ?? answerDeliveryUncertain(reason);
}

async function persistConsumedReply(
  consumer: ConsumerSession,
  observed: SubmittedDelegationRun,
  interactionStore: DelegationInteractionStore,
  deliveryStore: AnswerDeliveryStore,
  turnIndex: number
): Promise<SubmittedDelegationRun> {
  const session = await interactionStore.readSession(observed.repoId, observed.runId);
  if (
    session === undefined
    || session.turn_index !== turnIndex
    || session.last_consumed_reply_turn_index !== null
      && session.last_consumed_reply_turn_index > turnIndex
  ) {
    throw answerDeliveryInvalid("session_round_conflict");
  }

  if (session.last_consumed_reply_turn_index !== turnIndex) {
    await consumer.refreshOwnedLease(observed);
    await interactionStore.writeSession({
      repo_id: session.repo_id,
      run_id: session.run_id,
      provider: session.provider,
      thread_id: session.thread_id,
      turn_index: session.turn_index,
      ...(session.max_runtime_ms === undefined ? {} : { max_runtime_ms: session.max_runtime_ms }),
      active_runtime_ms: session.active_runtime_ms,
      last_consumed_reply_turn_index: turnIndex,
      created_at: session.created_at
    });
  }

  const runStore = new DelegationRunStore(observed.root, { now: consumer.now });
  const currentStatus = await runStore.readStatus(observed.runId);
  if (currentStatus === undefined) {
    throw answerDeliveryInvalid("status_missing");
  }
  assertStatusBinding(
    { repoId: observed.repoId, runId: observed.runId },
    observed.run,
    currentStatus
  );

  // Use the same resume boundary as restart reconciliation. Writing running
  // directly would charge the entire interval spent waiting for the user.
  const current = { ...observed, status: currentStatus };
  const resumed = isResumedExecutionStatus(observed.operation.status)
    ? await mapAwaitingInputToRunning(consumer, current)
    : current;

  const inputReceivedSummary = `input_received turn ${turnIndex}`;
  const events = await runStore.readEvents(observed.runId, observed.repoId);
  if (lifecycleEventIndex(events, "input_received", inputReceivedSummary) === -1) {
    await consumer.refreshOwnedLease(observed);
    await runStore.appendEvent({
      repo_id: observed.repoId,
      run_id: observed.runId,
      event_type: "input_received",
      summary: inputReceivedSummary
    });
  }

  await consumer.refreshOwnedLease(observed);
  await deliveryStore.consume(observed.repoId, observed.runId);
  return resumed;
}
