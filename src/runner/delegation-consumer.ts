import { hostname } from "node:os";
import {
  AgentRunnerAttemptSchema,
  DEFAULT_AGENT_RUNNER_MAX_RUNTIME_MS,
  type AgentRunnerAttempt,
  type AgentRunnerControlPlaneProjection,
  type AgentRunnerControlPlaneState,
  type AgentInteractionQuestion,
  type AgentInteractionReply,
  type AgentRunnerSession,
  type AgentRunnerStatus
} from "../delegation/artifact-contracts.js";
import { DelegationAttemptStore } from "../delegation/attempt-store.js";
import {
  AnswerDeliveryStore,
  type AnswerDeliveryRecord
} from "../delegation/answer-delivery-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationInteractionStore } from "../delegation/interaction-store.js";
import {
  DelegationRunStore,
  type DelegationRunRecord
} from "../delegation/run-store.js";
import { RunnerLockStore, type RunnerLockOwnership } from "../delegation/runner-lock-store.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { RootRegistry } from "../services/root-registry.js";
import { AgentRunRuntimeReader } from "../services/agent-run-runtime-reader.js";
import { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import type {
  ControlPlaneAnswerAcknowledgement,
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
import { sleepUntil } from "./runner-sleep.js";

export type DelegationRunSelectionInput = {
  repoId: string;
  runId: string;
};

export type EligibleDelegationRun = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  existingStatus?: AgentRunnerStatus;
};

export type ClaimedDelegationRun = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  status: AgentRunnerStatus;
};

export type SubmittedDelegationRun = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  status: AgentRunnerStatus;
  operation: ControlPlaneOperation;
  recoveryStopReason?: Exclude<DelegationPollStopReason, "poll_not_recommended" | "runtime_budget_exhausted">;
};

export type PendingInteractionsObservation = {
  operationId: string;
  threadId?: string;
  turnId?: string;
  interactions: ValidatedPendingInteraction[];
  ignoredUnrelatedCount: number;
};

export type DelegationPollStopReason =
  | "completed_observed"
  | "awaiting_input"
  | "failed"
  | "canceled"
  | "poll_not_recommended"
  | "runtime_budget_exhausted"
  | "stop_requested";

/**
 * Bounded seam for a stop-aware caller. Without a signal the poll keeps its
 * historical blocking behavior; `onIdle` runs before every upstream wait so a
 * lease heartbeat can never be starved by a long polling recommendation.
 */
export type DelegationPollOptions = {
  signal?: AbortSignal;
  onIdle?: () => Promise<void>;
};

export type PolledDelegationRun = SubmittedDelegationRun & {
  stopReason: DelegationPollStopReason;
  observations: number;
};

type AnswerDeliveryEvidence =
  | "answered_exact"
  | "answered_conflict"
  | "answered_unverifiable"
  | "pending"
  | "missing"
  | "auto_declined"
  | "expired"
  | "failed"
  | "orphaned_after_app_server_exit";

export type DelegationConsumerControlPlaneOptions = {
  executablePath: string;
  callTimeoutMs?: number;
};

export type DelegationConsumerOptions = {
  registry: RootRegistry;
  controlPlane?: DelegationConsumerControlPlaneOptions;
};

const TERMINAL_STATUSES = new Set<AgentRunnerStatus["status"]>([
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
]);

/**
 * Longest part of an upstream polling recommendation that may pass without
 * re-running the caller's idle hook. Slicing keeps a lease heartbeat, and the
 * detection of a takeover, independent of the recommended wait length.
 */
export const POLL_IDLE_SLICE_MS = 1_000;

type DelegationV3RunRecord = DelegationRunRecord & {
  manifest: DelegationRunManifestV3;
};

type SubmittedOperationBinding = {
  operationId: string;
  clientRequestId: string;
  projectId: string;
  completionRecorded: boolean;
};

type SubmittedObservationContext = {
  binding: SubmittedOperationBinding;
  selected: EligibleDelegationRun;
  status: AgentRunnerStatus;
  controlPlane: DelegationConsumerControlPlaneOptions;
};

type MappedObservation = {
  observed: SubmittedDelegationRun;
  stopReason?: Exclude<DelegationPollStopReason, "poll_not_recommended" | "runtime_budget_exhausted">;
};

export class DelegationConsumer {
  private readonly registry: RootRegistry;
  private readonly controlPlane: DelegationConsumerOptions["controlPlane"];
  private readonly ownedRunKeys = new Set<string>();
  private readonly ownedRunLeases = new Map<string, RunnerLockOwnership>();
  private readonly submittedOperationBindings = new Map<string, SubmittedOperationBinding>();

  constructor(options: DelegationConsumerOptions) {
    this.registry = options.registry;
    this.controlPlane = options.controlPlane;
  }

  async claim(input: DelegationRunSelectionInput): Promise<ClaimedDelegationRun> {
    const selected = await this.selectStatic(input);
    const hadLease = this.hasOwnedLease(selected);
    let acquiredLease = false;
    try {
      // A consumer that already owns this run may be retrying a duplicate
      // claim. Inspect the current status under that ownership before sending
      // another heartbeat so a rejected no-op leaves the lifecycle artifacts
      // byte-identical. A pending/absent status still proceeds through the
      // normal refresh and authoritative reread below before mutation.
      if (hadLease) {
        const observed = await this.readSelectedStatus(selected, true);
        const observedStatus = observed.existingStatus;
        if (observedStatus !== undefined && observedStatus.status !== "pending") {
          if (TERMINAL_STATUSES.has(observedStatus.status)) {
            throw policyBlocked(
              "terminal_status",
              "Delegation run cannot be claimed because its existing runner status is terminal."
            );
          }
          throw lockActive(
            "existing_active_state",
            "Delegation run already has an active runner state."
          );
        }
      }
      acquiredLease = await this.ensureRecoveryLease(selected);
      const current = await this.readSelectedStatus(selected, true);
      const existingStatus = current.existingStatus;
      if (existingStatus !== undefined && existingStatus.status !== "pending") {
        if (TERMINAL_STATUSES.has(existingStatus.status)) {
          throw policyBlocked(
            "terminal_status",
            "Delegation run cannot be claimed because its existing runner status is terminal."
          );
        }
        throw lockActive(
          "existing_active_state",
          "Delegation run already has an active runner state."
        );
      }

      const timestamp = new Date().toISOString();
      const store = new DelegationRunStore(current.root);
      const status = await store.writeStatus(buildClaimedStatus(current, existingStatus, timestamp));
      await store.appendEvent({
        repo_id: current.repoId,
        run_id: current.runId,
        event_type: "claimed",
        timestamp
      });
      return {
        repoId: current.repoId,
        runId: current.runId,
        root: current.root,
        run: current.run,
        status
      };
    } catch (error) {
      if (acquiredLease && !hadLease) await this.releaseLeaseQuietly(selected);
      throw error;
    }
  }

  async submitClaimed(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    if (!this.ownedRunKeys.has(ownershipKey(input.repoId, input.runId))) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }

    const selected = await this.selectStatic(input);
    await this.ensureRecoveryLease(selected);
    const current = await this.readSelectedStatus(selected, true);
    const existingStatus = current.existingStatus;
    if (existingStatus === undefined || existingStatus.status !== "claimed") {
      if (existingStatus !== undefined && TERMINAL_STATUSES.has(existingStatus.status)) {
        throw policyBlocked(
          "terminal_status",
          "Delegation run cannot be submitted because its existing runner status is terminal."
        );
      }
      throw lockActive("existing_active_state", "Delegation run is not in the claimed state.");
    }
    const submitted = await this.reconcileOwnedSubmission(current, existingStatus, true);
    return this.consumePendingReply(input, submitted);
  }

  /** Reconcile a claimed, running, or interaction-waiting run after a consumer restart. */
  async reconcileSubmission(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    const selected = await this.selectStatic(input);
    const hadLease = this.hasOwnedLease(selected);
    let acquiredLease = false;
    try {
      acquiredLease = await this.ensureRecoveryLease(selected);
      const current = await this.readSelectedStatus(selected, true);
      const existingStatus = current.existingStatus;
      if (existingStatus === undefined || existingStatus.status === "pending") {
        throw lockActive(
          "recovery_requires_claim",
          "Delegation submission reconciliation requires an existing claimed or active runner state."
        );
      }
      if (TERMINAL_STATUSES.has(existingStatus.status)) {
        throw policyBlocked("terminal_status", "Delegation run is not eligible for submission reconciliation.");
      }
      if (!["claimed", "running", "awaiting_input"].includes(existingStatus.status)) {
        throw lockActive("existing_active_state", "Delegation run is not eligible for submission reconciliation.");
      }

      if (
        existingStatus.status === "awaiting_input"
        && await this.hasPendingAnswerRecovery(current, input)
      ) {
        return await this.consumePendingReply(input);
      }

      const submitted = await this.reconcileOwnedSubmission(
        current,
        existingStatus,
        existingStatus.status !== "awaiting_input"
      );
      return this.consumePendingReply(input, submitted);
    } catch (error) {
      if (isRunnerLockActive(error)) {
        // Preserve the historical terminal-policy error for callers that
        // encounter a foreign lease. This read only classifies the failure;
        // no lifecycle or recovery mutation is permitted without ownership.
        const observed = await this.readSelectedStatus(selected, true).catch(() => undefined);
        if (observed?.existingStatus !== undefined && TERMINAL_STATUSES.has(observed.existingStatus.status)) {
          throw policyBlocked("terminal_status", "Delegation run is not eligible for submission reconciliation.");
        }
      }
      if (acquiredLease && !hadLease) await this.releaseLeaseQuietly(selected);
      throw error;
    }
  }

  /**
   * Acquire the run lease before reading mutable status for the explicit
   * single-run entrypoint. The returned status is authoritative for this
   * ownership interval and may safely drive the next action.
   */
  async selectOwnedForSingleRun(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const selected = await this.selectStatic(input);
    const hadLease = this.hasOwnedLease(selected);
    let acquiredLease = false;
    try {
      acquiredLease = await this.ensureRecoveryLease(selected);
      return await this.readSelectedStatus(selected, true);
    } catch (error) {
      if (acquiredLease && !hadLease) await this.releaseLeaseQuietly(selected);
      throw error;
    }
  }

  /** Backward-compatible name for the ownership-aware single-run selection. */
  async selectForSingleRun(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    return this.selectOwnedForSingleRun(input);
  }

  /** Refresh the lease owned by this consumer for a selected run. */
  async refreshOwned(input: DelegationRunSelectionInput): Promise<void> {
    const selected = await this.selectStatic(input);
    await this.refreshOwnedLease(selected);
  }

  /** Acquire the existing Stage 4A lease for a single-run state decision. */
  async acquireLease(input: DelegationRunSelectionInput): Promise<void> {
    const selected = await this.selectStatic(input);
    await this.ensureRecoveryLease(selected);
  }

  /** Release only the lease owned by this consumer for the selected run. */
  async releaseOwned(input: DelegationRunSelectionInput): Promise<void> {
    const key = ownershipKey(input.repoId, input.runId);
    const lease = this.ownedRunLeases.get(key);
    if (lease === undefined) return;
    this.ownedRunLeases.delete(key);
    this.ownedRunKeys.delete(key);
    const repository = this.registry.get(input.repoId);
    await new RunnerLockStore(repository.root).release(lease);
  }

  /** Release all leases held by this consumer at a bounded invocation end. */
  async close(): Promise<void> {
    let firstError: unknown;
    for (const [key, lease] of [...this.ownedRunLeases.entries()]) {
      this.ownedRunLeases.delete(key);
      this.ownedRunKeys.delete(key);
      try {
        const repository = this.registry.get(lease.repo_id);
        await new RunnerLockStore(repository.root).release(lease);
      } catch (error) {
        // A stale-owner handoff or another compliant release may have already
        // replaced this lease. Never attempt cleanup by path and do not mask a
        // benign ownership-loss condition.
        if (!isRunnerLockLost(error) && firstError === undefined) firstError = error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async hasPendingAnswerRecovery(
    selected: EligibleDelegationRun,
    input: DelegationRunSelectionInput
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

    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    try {
      await connectHealthyAdapter(adapter);
      const operation = await readBoundOperation(adapter, context.binding);
      return !TERMINAL_OPERATION_STATUSES.has(operation.status);
    } finally {
      await adapter.close();
    }
  }

  private async reconcileOwnedSubmission(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus,
    allowSubmit: boolean
  ): Promise<SubmittedDelegationRun> {
    const controlPlane = this.requireControlPlane();
    const stateStore = new ControlPlaneStateStore(selected.root);
    const attemptStore = new DelegationAttemptStore(selected.root);
    let state = await stateStore.read(selected.repoId, selected.runId);
    const attempt = await attemptStore.read(selected.repoId, selected.runId);
    if (attempt !== undefined) {
      assertStartAttempt(attempt, selected.repoId, selected.runId);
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

    // Establish the durable run identity before opening the external control
    // plane. This leaves a validated checkpoint even if health/preflight or
    // the subsequent submit call fails.
    if (state === undefined && allowSubmit) {
      state = await stateStore.create({
        repo_id: selected.repoId,
        run_id: selected.runId
      });
    }

    const adapter = this.createAdapterFor(selected, controlPlane);
    try {
      await connectHealthyAdapter(adapter);

      if (state?.operation_id !== null && state !== undefined) {
        let expectedProjectId = state.project_id;
        if (expectedProjectId === null) {
          const preflight = await readReadyPreflight(adapter);
          expectedProjectId = preflight.projectId;
        }

        const binding = bindingFromState(state, expectedProjectId);
        const operation = await readBoundOperation(adapter, binding);
        state = await updateControlPlaneState(stateStore, state, {
          ...(state.project_id === null ? { project_id: operation.projectId } : {})
        });
        await attemptStore.settleStart(
          selected.repoId,
          selected.runId,
          status.started_at ?? undefined
        );
        this.rememberBinding(selected.repoId, selected.runId, state);
        const reconciled = await this.convergeLocalSubmission(selected, status, operation, adapter);
        const latestState = await stateStore.read(selected.repoId, selected.runId);
        if (latestState !== undefined && latestState.last_external_status !== operation.status) {
          await this.refreshOwnedLeaseForObservation(reconciled);
          await updateControlPlaneState(stateStore, latestState, {
            last_external_status: operation.status
          });
        }
        return reconciled;
      }

      if (!allowSubmit) {
        throw controlPlaneBindingMissing();
      }

      const preflight = await readReadyPreflight(adapter);
      if (state === undefined) {
        throw controlPlaneBindingMissing();
      }
      if (state.project_id !== null && state.project_id !== preflight.projectId) {
        throw controlPlaneResponseInvalid("project_identity");
      }
      if (state.project_id === null) {
        state = await updateControlPlaneState(stateStore, state, {
          project_id: preflight.projectId
        });
      }
      await attemptStore.beginStart(
        selected.repoId,
        selected.runId,
        status.started_at ?? undefined
      );

      const operation = await adapter.submit(selected.runId);
      assertSubmittedOperation(operation, selected.repoId, selected.runId, preflight.projectId);

      state = await updateControlPlaneState(stateStore, state, {
        operation_id: operation.operationId,
        project_id: operation.projectId,
        last_external_status: operation.status
      });
      await attemptStore.settleStart(
        selected.repoId,
        selected.runId,
        status.started_at ?? undefined
      );
      this.rememberBinding(selected.repoId, selected.runId, state);
      return this.convergeLocalSubmission(selected, status, operation, adapter);
    } finally {
      await adapter.close();
    }
  }

  private async convergeLocalSubmission(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus,
    operation: ControlPlaneOperation,
    adapter: CodexControlPlaneAdapter
  ): Promise<SubmittedDelegationRun> {
    const observed = buildSubmittedObservation(selected, status, operation);
    if (status.status === "awaiting_input") {
      const mapped = await this.mapObservedOperation(observed, adapter);
      return mapped.stopReason === undefined
        ? mapped.observed
        : { ...mapped.observed, recoveryStopReason: mapped.stopReason };
    }
    if (operation.status === "waiting_for_approval") {
      throw pendingInteractionProjectionInvalid("unsupported_type");
    }
    if (operation.status === "waiting_for_user_input") {
      return await this.projectWaitingForUserInput(observed, adapter);
    }

    const store = new DelegationRunStore(selected.root);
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

  private async ensureRecoveryLease(selected: EligibleDelegationRun): Promise<boolean> {
    const key = ownershipKey(selected.repoId, selected.runId);
    const existing = this.ownedRunLeases.get(key);
    const store = new RunnerLockStore(selected.root);
    if (existing !== undefined) {
      await this.refreshOwnedLease(selected);
      return false;
    }

    const lockHostname = hostname();
    const lease = await store.acquire({
      repo_id: selected.repoId,
      run_id: selected.runId,
      owner_id: `gpt-repo-runner:${process.pid}:${lockHostname}`.slice(0, 128),
      pid: process.pid,
      hostname: lockHostname
    });
    this.rememberLease(lease);
    return true;
  }

  private rememberLease(lease: RunnerLockOwnership): void {
    const key = ownershipKey(lease.repo_id, lease.run_id);
    this.ownedRunKeys.add(key);
    this.ownedRunLeases.set(key, lease);
  }

  private rememberBinding(repoId: string, runId: string, state: AgentRunnerControlPlaneState): void {
    const binding = bindingFromState(state);
    const key = ownershipKey(repoId, runId);
    const previous = this.submittedOperationBindings.get(key);
    this.submittedOperationBindings.set(key, {
      ...binding,
      completionRecorded: previous?.completionRecorded ?? false
    });
  }

  private requireControlPlane(): DelegationConsumerControlPlaneOptions {
    const controlPlane = this.controlPlane;
    if (controlPlane === undefined) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
        "Codex control-plane executable is not configured.",
        { diagnostics: { category: "configuration" } }
      );
    }
    return controlPlane;
  }

  async observeSubmitted(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    try {
      await connectHealthyAdapter(adapter);
      const operation = await readBoundOperation(adapter, context.binding);
      return buildSubmittedObservation(context.selected, context.status, operation);
    } finally {
      await adapter.close();
    }
  }

  /**
   * Observe only pending interactions for the operation bound to this run.
   * Provider extensions are discarded by the validator and this method never
   * writes runner lifecycle, interaction, or control-plane state.
   */
  async observePendingInteractions(input: DelegationRunSelectionInput): Promise<PendingInteractionsObservation> {
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    try {
      await connectHealthyAdapter(adapter);
      const operation = await readBoundOperation(adapter, context.binding);
      return await this.readValidatedPendingInteractions(adapter, operation);
    } finally {
      await adapter.close();
    }
  }

  async projectPendingInteractions(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    try {
      await connectHealthyAdapter(adapter);
      const operation = await readBoundOperation(adapter, context.binding);
      return await this.projectWaitingForUserInput(
        buildSubmittedObservation(context.selected, context.status, operation),
        adapter
      );
    } finally {
      await adapter.close();
    }
  }

  /**
   * Consume the immutable public reply for the currently projected question.
   * The private delivery checkpoint is written before the upstream call and
   * is only advanced after the upstream reports the exact interaction as
   * answered. No answer text is copied into runner metadata.
   */
  async consumePendingReply(
    input: DelegationRunSelectionInput,
    fallback?: SubmittedDelegationRun
  ): Promise<SubmittedDelegationRun> {
    if (
      fallback?.recoveryStopReason === "completed_observed"
      || fallback?.recoveryStopReason === "failed"
      || fallback?.recoveryStopReason === "canceled"
    ) {
      return fallback;
    }
    const context = await this.resolveSubmittedObservation(input);
    const interactionStore = new DelegationInteractionStore(context.selected.root);
    const deliveryStore = new AnswerDeliveryStore(context.selected.root);
    const session = await interactionStore.readSession(context.selected.repoId, context.selected.runId);
    let delivery = await deliveryStore.read(context.selected.repoId, context.selected.runId);

    if (session === undefined || session.turn_index < 1) {
      if (delivery !== undefined && delivery.state !== "consumed") {
        throw answerDeliveryInvalid("session_missing");
      }
      return fallback ?? this.observeSubmitted(input);
    }
    if (delivery !== undefined
      && session.turn_index < delivery.turn_index
      || delivery !== undefined
        && session.turn_index > delivery.turn_index
        && delivery.state !== "consumed") {
      throw answerDeliveryInvalid("session_round_conflict");
    }

    if (delivery === undefined && context.status.status !== "awaiting_input") {
      return fallback ?? this.observeSubmitted(input);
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
      ) return fallback ?? this.observeSubmitted(input);
      throw answerDeliveryInvalid("reply_missing");
    }
    if (question === undefined) {
      throw answerDeliveryInvalid("question_missing");
    }
    const projection = await this.readBoundProjection(context.selected);
    const target = validateReplyTarget(
      question.question,
      question.sha256,
      reply,
      projection,
      turnIndex
    );

    if (delivery === undefined) {
      if (context.status.status !== "awaiting_input") {
        throw new RepoReaderError(
          "RUNNER_REPLY_STALE",
          "The selected run is not awaiting a reply for this turn."
        );
      }
      await this.refreshOwnedLease(context.selected);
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
    } else if (!sameAnswerDeliveryTarget(delivery, projection, question.sha256, turnIndex)) {
      if (delivery.state !== "consumed" || turnIndex !== delivery.turn_index + 1) {
        throw answerDeliveryInvalid("delivery_target_conflict");
      }
      await this.refreshOwnedLease(context.selected);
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

    const adapter = this.createAdapter({
      ...context,
      status: context.status
    });
    try {
      await connectHealthyAdapter(adapter);
      let operation = await readBoundOperation(adapter, context.binding);
      let observed = buildSubmittedObservation(context.selected, context.status, operation);
      let acknowledged = delivery.state === "acknowledged" || delivery.state === "consumed";

      if (delivery.state === "intent") {
        const evidence = await this.observeAnswerDeliveryEvidence(
          adapter,
          operation,
          projection,
          target.answers
        );
        if (evidence === "answered_exact") {
          acknowledged = true;
        } else if (isResolvedAnswerDeliveryEvidence(evidence)) {
          await this.markAnswerDeliveryUncertain(deliveryStore, answerEvidenceDiagnostic(evidence), observed);
        } else if (operation.status === "waiting_for_approval") {
          await this.markAnswerDeliveryUncertain(deliveryStore, "unsupported_type", observed);
        } else if (operation.status === "waiting_for_user_input" && evidence === "pending") {
          acknowledged = await this.deliverAnswer(
            adapter,
            operation,
            projection,
            target.answers,
            deliveryStore,
            observed
          );
        } else {
          await this.markAnswerDeliveryUncertain(
            deliveryStore,
            operation.status === "waiting_for_user_input"
              ? "interaction_not_found"
              : "interaction_not_pending",
            observed
          );
        }
      }

      if (!acknowledged) {
        throw answerDeliveryUncertain(delivery.diagnostic);
      }
      if (delivery.state === "intent") {
        await this.refreshOwnedLeaseForObservation(observed);
        delivery = await deliveryStore.acknowledge(observed.repoId, observed.runId);
      }

      // The acknowledgement proves delivery, but the operation status may
      // still be the pre-answer waiting state. Re-read it before deciding
      // whether local execution has actually resumed.
      try {
        operation = await readBoundOperation(adapter, context.binding);
        observed = buildSubmittedObservation(context.selected, context.status, operation);
      } catch {
        // Keep the authoritative answer acknowledgement; the next invocation
        // will reconcile the operation without issuing a replacement answer.
      }

      const consumed = await this.persistConsumedReply(
        observed,
        interactionStore,
        deliveryStore,
        turnIndex
      );
      if (operation.status === "waiting_for_user_input") {
        const next = await this.projectNextPendingInteraction(
          consumed,
          adapter,
          projection.interaction_id,
          turnIndex
        );
        if (next !== undefined) return next;
      }
      if (isResumedExecutionStatus(operation.status) || TERMINAL_OPERATION_STATUSES.has(operation.status)) {
        const mapped = await this.mapObservedOperation(consumed, adapter);
        return mapped.stopReason === undefined
          ? mapped.observed
          : { ...mapped.observed, recoveryStopReason: mapped.stopReason };
      }
      return consumed;
    } finally {
      await adapter.close();
    }
  }

  async observeAndMapSubmitted(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    try {
      await connectHealthyAdapter(adapter);
      const operation = await readBoundOperation(adapter, context.binding);
      return (await this.mapObservedOperation(
        buildSubmittedObservation(context.selected, context.status, operation),
        adapter
      )).observed;
    } finally {
      await adapter.close();
    }
  }

  async pollSubmitted(
    input: DelegationRunSelectionInput,
    options: DelegationPollOptions = {}
  ): Promise<PolledDelegationRun> {
    const pollStartedAt = Date.now();
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    let observations = 0;
    const maxRuntimeMs = context.selected.run.runner.max_runtime_ms ?? DEFAULT_AGENT_RUNNER_MAX_RUNTIME_MS;
    const startedAt = parseTimestamp(context.status.started_at) ?? pollStartedAt;
    let status = context.status;
    let operation: ControlPlaneOperation;

    try {
      await connectHealthyAdapter(adapter);
      operation = await readBoundOperation(adapter, context.binding);
      observations += 1;

      let mapped = await this.mapObservedOperation(
        buildSubmittedObservation(context.selected, status, operation),
        adapter
      );
      let observed = mapped.observed;
      status = observed.status;

      if (mapped.stopReason !== undefined) {
        return { ...observed, stopReason: mapped.stopReason, observations };
      }

      while (true) {
        if (options.signal?.aborted) {
          return { ...observed, stopReason: "stop_requested", observations };
        }
        if (!operation.pollRecommended) {
          return { ...observed, stopReason: "poll_not_recommended", observations };
        }

        const remainingMs = maxRuntimeMs - Math.max(0, Date.now() - startedAt);
        if (remainingMs <= 0) {
          return { ...observed, stopReason: "runtime_budget_exhausted", observations };
        }

        const delayMs = operation.recommendedPollAfterSeconds * 1_000;
        if (delayMs >= remainingMs) {
          return { ...observed, stopReason: "runtime_budget_exhausted", observations };
        }
        // Lease liveness runs before the wait: a long recommendation must not
        // be able to starve the caller's heartbeat.
        await options.onIdle?.();
        if (options.signal?.aborted) {
          return { ...observed, stopReason: "stop_requested", observations };
        }
        if (delayMs > 0) {
          if (options.signal === undefined) {
            await delay(delayMs);
          } else {
            await waitForRecommendedPoll(delayMs, options.signal, options.onIdle);
          }
        }
        if (options.signal?.aborted) {
          return { ...observed, stopReason: "stop_requested", observations };
        }
        const remainingAfterDelayMs = maxRuntimeMs - Math.max(0, Date.now() - startedAt);
        if (remainingAfterDelayMs <= 0) {
          return { ...observed, stopReason: "runtime_budget_exhausted", observations };
        }

        operation = await readBoundOperation(adapter, context.binding);
        observations += 1;
        mapped = await this.mapObservedOperation(
          buildSubmittedObservation(context.selected, status, operation),
          adapter
        );
        observed = mapped.observed;
        status = observed.status;
        if (mapped.stopReason !== undefined) {
          return { ...observed, stopReason: mapped.stopReason, observations };
        }
      }
    } finally {
      await adapter.close();
    }
  }

  private async resolveSubmittedObservation(
    input: DelegationRunSelectionInput
  ): Promise<SubmittedObservationContext> {
    const key = ownershipKey(input.repoId, input.runId);
    if (!this.ownedRunKeys.has(key)) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }

    const selected = await this.select(input);
    const persisted = await new ControlPlaneStateStore(selected.root).read(selected.repoId, selected.runId);
    const binding = persisted === undefined || persisted.operation_id === null
      ? this.submittedOperationBindings.get(key)
      : bindingFromState(persisted);
    if (binding === undefined) {
      throw controlPlaneBindingMissing();
    }

    const status = selected.existingStatus;
    if (status === undefined || !["running", "awaiting_input"].includes(status.status)) {
      throw lockActive("existing_active_state", "Delegation run is not in the running state.");
    }
    const controlPlane = this.controlPlane;
    if (controlPlane === undefined) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
        "Codex control-plane executable is not configured.",
        { diagnostics: { category: "configuration" } }
      );
    }

    if (persisted !== undefined && persisted.operation_id !== null) {
      this.rememberBinding(selected.repoId, selected.runId, persisted);
    }
    return { binding, selected, status, controlPlane };
  }

  private createAdapter(context: SubmittedObservationContext): CodexControlPlaneAdapter {
    return this.createAdapterFor(context.selected, context.controlPlane);
  }

  private createAdapterFor(
    selected: EligibleDelegationRun,
    controlPlane: DelegationConsumerControlPlaneOptions
  ): CodexControlPlaneAdapter {
    return new CodexControlPlaneAdapter({
      executablePath: controlPlane.executablePath,
      repository: { repoId: selected.repoId, root: selected.root },
      ...(controlPlane.callTimeoutMs === undefined
        ? {}
        : { callTimeoutMs: controlPlane.callTimeoutMs })
    });
  }

  private async projectWaitingForUserInput(
    observed: SubmittedDelegationRun,
    adapter: CodexControlPlaneAdapter
  ): Promise<SubmittedDelegationRun> {
    if (observed.operation.status === "waiting_for_approval") {
      throw pendingInteractionProjectionInvalid("unsupported_type");
    }
    const validation = await this.readValidatedPendingInteractions(adapter, observed.operation);
    const supported = validation.interactions
      .filter((interaction) => interaction.interactionType === "user_input")
      .sort((left, right) => stablePendingInteractionOrder(left, right));
    const interactionStore = new DelegationInteractionStore(observed.root);
    const state = await new ControlPlaneStateStore(observed.root).read(observed.repoId, observed.runId);
    const previous = state?.projection;
    const existingSession = await interactionStore.readSession(observed.repoId, observed.runId);
    if (previous !== undefined) {
      const previousCandidate = supported.find((candidate) =>
        sameInteractionProjectionBinding(previous, candidate)
      );
      if (previousCandidate !== undefined) {
        return this.projectInteraction(observed, previousCandidate);
      }
      const resumed = observed.status.status === "running"
        && await this.hasResumeEvidence(observed, previous.turn_index);
      const consumedPreviousReply = await this.hasConsumedReplyEvidence(observed, previous.turn_index);
      const reconciled = resumed || consumedPreviousReply;
      if (!reconciled) {
        const resolvedStatus = await this.readResolvedProjectedInteractionStatus(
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
      return this.projectInteraction(observed, supported[0]!, previous.turn_index + 1);
    }
    if (existingSession !== undefined && existingSession.turn_index > 0) {
      throw pendingInteractionProjectionInvalid("projection_binding_missing");
    }
    if (supported.length === 0) {
      throw pendingInteractionProjectionInvalid(
        validation.interactions.length === 0 ? "missing_user_input" : "unsupported_type"
      );
    }
    return this.projectInteraction(observed, supported[0]!);
  }

  private async readValidatedPendingInteractions(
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

  private async readResolvedProjectedInteractionStatus(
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
      const interaction = await this.readAnswerDeliveryInteraction(adapter, operation, projection, status);
      if (interaction !== undefined) return status;
    }
    return undefined;
  }

  private async projectInteraction(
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
    await this.assertProjectedInputEventState(observed, normalized.projection);

    if (!sameBinding) {
      await this.refreshOwnedLeaseForObservation(observed);
      await stateStore.update({
        repo_id: observed.repoId,
        run_id: observed.runId,
        projection: normalized.projection
      });
    }

    if (persistedQuestion === undefined) {
      await this.refreshOwnedLeaseForObservation(observed);
      await interactionStore.writeQuestion({
        ...normalized.question,
        created_at: createdAt
      });
    }

    await this.ensureProjectionSession(
      observed,
      interactionStore,
      existingSession,
      normalized.projection
    );

    let mapped = observed;
    if (observed.status.status !== "awaiting_input") {
      await this.refreshOwnedLeaseForObservation(observed);
      const status = await new DelegationRunStore(observed.root).writeStatus(
        buildObservedLifecycleStatus(observed.status, "awaiting_input", new Date().toISOString())
      );
      mapped = { ...observed, status };
    }
    await this.appendProjectedInputEvent(mapped, normalized.projection, createdAt);
    return mapped;
  }

  private async readBoundProjection(
    selected: EligibleDelegationRun
  ): Promise<AgentRunnerControlPlaneProjection> {
    const state = await new ControlPlaneStateStore(selected.root).read(selected.repoId, selected.runId);
    if (
      state === undefined
      || state.operation_id === null
      || state.projection === undefined
      || state.projection.operation_id !== state.operation_id
      || state.projection.interaction_type !== "user_input"
    ) {
      throw answerDeliveryInvalid("projection_binding_missing");
    }
    return state.projection;
  }

  private async observeAnswerDeliveryEvidence(
    adapter: CodexControlPlaneAdapter,
    operation: ControlPlaneOperation,
    projection: AgentRunnerControlPlaneProjection,
    expectedAnswers: Record<string, string>
  ): Promise<AnswerDeliveryEvidence> {
    const answered = await this.readAnswerDeliveryInteraction(adapter, operation, projection, "answered");
    if (answered !== undefined) {
      return classifyAnsweredInteraction(answered, expectedAnswers);
    }
    const pending = await this.readAnswerDeliveryInteraction(adapter, operation, projection, "pending");
    if (pending !== undefined) return "pending";
    for (const status of ["auto_declined", "expired", "failed", "orphaned_after_app_server_exit"] as const) {
      const resolved = await this.readAnswerDeliveryInteraction(adapter, operation, projection, status);
      if (resolved !== undefined) return status;
    }
    return "missing";
  }

  private async readAnswerDeliveryInteraction(
    adapter: CodexControlPlaneAdapter,
    operation: ControlPlaneOperation,
    projection: AgentRunnerControlPlaneProjection,
    status: ControlPlanePendingInteractionStatus
  ): Promise<ControlPlanePendingInteraction | undefined> {
    let listed: ControlPlanePendingInteractions;
    try {
      listed = await adapter.listPendingInteractions(operation.operationId, status);
    } catch (error) {
      if (
        error instanceof RepoReaderError
        && error.code === "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
        && error.diagnostics.category === "schema"
        && error.diagnostics.tool === "codex_list_pending_interactions"
      ) {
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
      || match.kind !== "user_input"
      || match.threadId !== projection.thread_id
      || match.turnId !== projection.turn_id
    ) {
      throw answerDeliveryInvalid("interaction_identity_mismatch");
    }
    return match;
  }

  private async deliverAnswer(
    adapter: CodexControlPlaneAdapter,
    operation: ControlPlaneOperation,
    projection: AgentRunnerControlPlaneProjection,
    answers: Record<string, string>,
    deliveryStore: AnswerDeliveryStore,
    observed: SubmittedDelegationRun
  ): Promise<boolean> {
    const answer = {
      kind: "user_input" as const,
      interactionId: projection.interaction_id,
      answers
    };
    await this.refreshOwnedLeaseForObservation(observed);
    try {
      const response = await adapter.answerInteraction(answer);
      if (isAuthoritativeAnswerAcknowledgement(response)) {
        assertAnswerAcknowledgement(response, projection, answers);
        return true;
      }
    } catch {
      // The acknowledgement may have been lost after the upstream answer
      // was committed. Reconnect and inspect the exact interaction, but do
      // not retry: the upstream answer API has no duplicate-delivery key.
    }

    const evidence = await this.reconcileAnswerDeliveryEvidence(
      adapter,
      operation,
      projection,
      answers
    );
    if (evidence === "answered_exact") return true;
    await this.markAnswerDeliveryUncertain(
      deliveryStore,
      evidence === "pending" ? "answer_acknowledgement_invalid" : answerEvidenceDiagnostic(evidence),
      observed
    );
    return false;
  }

  private async reconcileAnswerDeliveryEvidence(
    adapter: CodexControlPlaneAdapter,
    operation: ControlPlaneOperation,
    projection: AgentRunnerControlPlaneProjection,
    expectedAnswers: Record<string, string>
  ): Promise<AnswerDeliveryEvidence> {
    try {
      await connectHealthyAdapter(adapter);
      return await this.observeAnswerDeliveryEvidence(adapter, operation, projection, expectedAnswers);
    } catch {
      return "missing";
    }
  }

  private async projectNextPendingInteraction(
    observed: SubmittedDelegationRun,
    adapter: CodexControlPlaneAdapter,
    previousInteractionId: string,
    previousTurnIndex: number
  ): Promise<SubmittedDelegationRun | undefined> {
    const validation = await this.readValidatedPendingInteractions(adapter, observed.operation);
    const supported = validation.interactions
      .filter((interaction) =>
        interaction.interactionType === "user_input"
        && interaction.interactionId !== previousInteractionId
      )
      .sort((left, right) => stablePendingInteractionOrder(left, right));
    if (supported.length === 0) {
      if (validation.interactions.some(({ interactionType, interactionId }) =>
        interactionId !== previousInteractionId && interactionType !== "user_input"
      )) {
        throw pendingInteractionProjectionInvalid("unsupported_type");
      }
      return undefined;
    }
    return this.projectInteraction(observed, supported[0]!, previousTurnIndex + 1);
  }

  private async markAnswerDeliveryUncertain(
    deliveryStore: AnswerDeliveryStore,
    reason: string,
    observed: SubmittedDelegationRun
  ): Promise<never> {
    await this.refreshOwnedLeaseForObservation(observed);
    await deliveryStore.markUncertain(observed.repoId, observed.runId, reason);
    throw answerDeliveryUncertain(reason);
  }

  private async persistConsumedReply(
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
      await this.refreshOwnedLeaseForObservation(observed);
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

    const runStore = new DelegationRunStore(observed.root);
    const currentStatus = await runStore.readStatus(observed.runId);
    if (currentStatus === undefined) {
      throw answerDeliveryInvalid("status_missing");
    }
    assertStatusBinding(
      { repoId: observed.repoId, runId: observed.runId },
      observed.run as DelegationV3RunRecord,
      currentStatus
    );

    let status = currentStatus;
    if (status.status === "awaiting_input" && isResumedExecutionStatus(observed.operation.status)) {
      await this.refreshOwnedLeaseForObservation(observed);
      status = await runStore.writeStatus(buildRunningStatus(status, new Date().toISOString()));
      await runStore.appendEventIfAbsent({
        repo_id: observed.repoId,
        run_id: observed.runId,
        event_type: "thread_resumed",
        summary: controlPlaneStateSummary(observed.operation)
      });
    }

    const inputReceivedSummary = `input_received turn ${turnIndex}`;
    const events = await runStore.readEvents(observed.runId, observed.repoId);
    const inputReceived = events.filter(
      (event) => event.event_type === "input_received" && event.summary === inputReceivedSummary
    );
    if (inputReceived.length > 1) {
      throw lifecycleEvidenceInvalid("Duplicate input_received lifecycle evidence was recorded.");
    }
    if (inputReceived.length === 0) {
      await this.refreshOwnedLeaseForObservation(observed);
      await runStore.appendEvent({
        repo_id: observed.repoId,
        run_id: observed.runId,
        event_type: "input_received",
        summary: inputReceivedSummary
      });
    }

    await this.refreshOwnedLeaseForObservation(observed);
    await deliveryStore.consume(observed.repoId, observed.runId);
    return buildSubmittedObservation(
      {
        repoId: observed.repoId,
        runId: observed.runId,
        root: observed.root,
        run: observed.run
      },
      status,
      observed.operation
    );
  }

  private async ensureProjectionSession(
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
    const runtime = await new AgentRunRuntimeReader(observed.root).read(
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
      active_runtime_ms: runtime.active_runtime_ms,
      last_consumed_reply_turn_index: existing?.last_consumed_reply_turn_index ?? null,
      created_at: existing?.created_at ?? projection.created_at,
      ...(existing?.max_runtime_ms === undefined
        ? observed.run.runner.max_runtime_ms === undefined
          ? {}
          : { max_runtime_ms: observed.run.runner.max_runtime_ms }
        : { max_runtime_ms: existing.max_runtime_ms })
    };
    await this.refreshOwnedLeaseForObservation(observed);
    return interactionStore.writeSession(input);
  }

  private async appendProjectedInputEvent(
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
    await this.refreshOwnedLeaseForObservation(observed);
    await store.appendEvent({
      repo_id: observed.repoId,
      run_id: observed.runId,
      event_type: "input_requested",
      timestamp,
      summary
    });
  }

  private async hasResumeEvidence(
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

  private async hasConsumedReplyEvidence(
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

  private async assertProjectedInputEventState(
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

  private async mapObservedOperation(
    observed: SubmittedDelegationRun,
    adapter: CodexControlPlaneAdapter
  ): Promise<MappedObservation> {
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
        await this.cacheExternalStatus(observed);
        return { observed };
      case "started":
      case "running":
      case "first_message_received":
        if (observed.status.status === "awaiting_input") {
          const resumed = await this.mapAwaitingInputToRunning(observed);
          await this.cacheExternalStatus(resumed);
          return { observed: resumed };
        }
        await this.cacheExternalStatus(observed);
        return { observed };
      case "waiting_for_approval":
        throw pendingInteractionProjectionInvalid("unsupported_type");
      case "waiting_for_user_input": {
        const mapped = await this.projectWaitingForUserInput(observed, adapter);
        await this.refreshOwnedLeaseForObservation(mapped);
        await this.cacheExternalStatus(mapped);
        return { observed: mapped, stopReason: "awaiting_input" };
      }
      case "failed":
      case "aborted":
      case "interrupted":
      case "orphaned":
      case "unknown_after_app_server_exit":
        {
          const mapped = await this.mapObservedLifecycle(observed, "failed", "failed");
          await this.cacheExternalStatus(mapped);
          return { observed: mapped, stopReason: "failed" };
        }
      case "cancelled":
      case "canceled":
        {
          const mapped = await this.mapObservedLifecycle(observed, "canceled", "canceled");
          await this.cacheExternalStatus(mapped);
          return { observed: mapped, stopReason: "canceled" };
        }
      case "completed": {
        const recoveringWaiting = observed.status.status === "awaiting_input";
        const reconciled = recoveringWaiting
          ? await this.mapAwaitingInputToRunning(observed, false)
          : observed;
        if (recoveringWaiting) await this.refreshOwnedLeaseForObservation(reconciled);
        await this.cacheExternalStatus(reconciled);
        const binding = this.submittedOperationBindings.get(ownershipKey(reconciled.repoId, reconciled.runId))!;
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
        if (recoveringWaiting) await this.refreshOwnedLeaseForObservation(reconciled);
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

  /** Keep only the bounded upstream observation cache current; local lifecycle
   * status remains authoritative and is mapped separately below. */
  private async cacheExternalStatus(observed: SubmittedDelegationRun): Promise<void> {
    const store = new ControlPlaneStateStore(observed.root);
    const current = await store.read(observed.repoId, observed.runId);
    if (current === undefined || current.operation_id !== observed.operation.operationId) return;
    await updateControlPlaneState(store, current, {
      last_external_status: observed.operation.status
    });
  }

  private async mapObservedLifecycle(
    observed: SubmittedDelegationRun,
    statusValue: "awaiting_input" | "failed" | "canceled",
    eventType: "input_requested" | "failed" | "canceled"
  ): Promise<SubmittedDelegationRun> {
    const store = new DelegationRunStore(observed.root);
    if (observed.status.status === statusValue) {
      if (observed.status.status === "awaiting_input") await this.refreshOwnedLeaseForObservation(observed);
      await store.appendEvent({
        repo_id: observed.repoId,
        run_id: observed.runId,
        event_type: eventType,
        summary: controlPlaneStateSummary(observed.operation)
      });
      return observed;
    }
    const timestamp = new Date().toISOString();
    if (observed.status.status === "awaiting_input") await this.refreshOwnedLeaseForObservation(observed);
    const status = await store.writeStatus(buildObservedLifecycleStatus(observed.status, statusValue, timestamp));
    if (observed.status.status === "awaiting_input") {
      await this.refreshOwnedLeaseForObservation({ ...observed, status });
    }
    await store.appendEvent({
      repo_id: observed.repoId,
      run_id: observed.runId,
      event_type: eventType,
      timestamp,
      summary: controlPlaneStateSummary(observed.operation)
    });
    return { ...observed, status };
  }

  private async mapAwaitingInputToRunning(
    observed: SubmittedDelegationRun,
    appendResumeEvent = true
  ): Promise<SubmittedDelegationRun> {
    if (observed.status.status !== "awaiting_input") return observed;
    const timestamp = new Date().toISOString();
    await this.refreshOwnedLeaseForObservation(observed);
    const status = await new DelegationRunStore(observed.root).writeStatus(
      buildRunningStatus(observed.status, timestamp)
    );
    const mapped = { ...observed, status };
    if (appendResumeEvent) {
      await this.refreshOwnedLeaseForObservation(mapped);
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

  async select(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const selected = await this.selectStatic(input);
    return this.readSelectedStatus(selected, false);
  }

  private async selectStatic(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const repository = this.registry.get(input.repoId);
    const root = repository.root;
    const store = new DelegationRunStore(root);
    const run = await store.readRun(input.runId);

    assertEligibleRun(input, run);

    return {
      repoId: input.repoId,
      runId: input.runId,
      root,
      run
    };
  }

  private async readSelectedStatus(
    selected: EligibleDelegationRun,
    allowTerminal: boolean
  ): Promise<EligibleDelegationRun> {
    const store = new DelegationRunStore(selected.root);
    const existingStatus = await store.readStatus(selected.runId);
    if (existingStatus !== undefined) {
      assertStatusBinding(
        { repoId: selected.repoId, runId: selected.runId },
        selected.run as DelegationV3RunRecord,
        existingStatus
      );
      if (TERMINAL_STATUSES.has(existingStatus.status) && !allowTerminal) {
        throw policyBlocked(
          "terminal_status",
          "Delegation run cannot be selected because its existing runner status is terminal."
        );
      }
    }

    return {
      ...selected,
      ...(existingStatus === undefined ? {} : { existingStatus })
    };
  }

  private hasOwnedLease(selected: EligibleDelegationRun): boolean {
    return this.ownedRunLeases.has(ownershipKey(selected.repoId, selected.runId));
  }

  private async releaseLeaseQuietly(selected: EligibleDelegationRun): Promise<void> {
    try {
      await this.releaseOwned({ repoId: selected.repoId, runId: selected.runId });
    } catch {
      // Preserve the authoritative operation failure. The lease store still
      // enforces token-bound release and stale-owner recovery on the next run.
    }
  }

  private async refreshOwnedLease(selected: EligibleDelegationRun): Promise<void> {
    const key = ownershipKey(selected.repoId, selected.runId);
    const existing = this.ownedRunLeases.get(key);
    if (existing === undefined) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }
    const refreshed = await new RunnerLockStore(selected.root).refresh(existing);
    this.rememberLease(refreshed);
  }

  private async refreshOwnedLeaseForObservation(observed: SubmittedDelegationRun): Promise<void> {
    await this.refreshOwnedLease({
      repoId: observed.repoId,
      runId: observed.runId,
      root: observed.root,
      run: observed.run
    });
  }
}

const TERMINAL_OPERATION_STATUSES = new Set<ControlPlaneOperation["status"]>([
  "completed",
  "failed",
  "aborted",
  "cancelled",
  "canceled",
  "interrupted",
  "orphaned",
  "unknown_after_app_server_exit"
]);

function validateReplyTarget(
  question: AgentInteractionQuestion,
  questionSha256: string,
  reply: AgentInteractionReply,
  projection: AgentRunnerControlPlaneProjection,
  turnIndex: number
): { answers: Record<string, string> } {
  if (
    reply.repo_id !== question.repo_id
    || reply.run_id !== question.run_id
    || reply.turn_index !== turnIndex
    || reply.question_sha256 !== questionSha256
  ) {
    throw new RepoReaderError(
      "RUNNER_REPLY_STALE",
      "The expected question binding is stale or does not match the current question."
    );
  }

  const questionShape = JSON.stringify(question.questions);
  const projectionShape = JSON.stringify(projection.questions.map(({ question_id, prompt, options }) => ({
    question_id,
    prompt,
    ...(options === undefined ? {} : { options })
  })));
  if (questionShape !== projectionShape) {
    throw answerDeliveryInvalid("question_projection_conflict");
  }

  const expectedIds = question.questions.map(({ question_id }) => question_id).sort();
  const suppliedIds = reply.answers.map(({ question_id }) => question_id).sort();
  if (
    expectedIds.length !== suppliedIds.length
    || new Set(suppliedIds).size !== suppliedIds.length
    || JSON.stringify(expectedIds) !== JSON.stringify(suppliedIds)
  ) {
    throw new RepoReaderError(
      "RUNNER_REPLY_STALE",
      "Answers must match every current question_id exactly once."
    );
  }

  const upstreamByLocalId = new Map(
    projection.questions.map(({ question_id, upstream_question_id }) => [question_id, upstream_question_id])
  );
  const answers: Record<string, string> = {};
  for (const answer of reply.answers) {
    const upstreamQuestionId = upstreamByLocalId.get(answer.question_id);
    if (upstreamQuestionId === undefined) {
      throw new RepoReaderError(
        "RUNNER_REPLY_STALE",
        "Answers must match every current question_id exactly once."
      );
    }
    answers[upstreamQuestionId] = answer.answer;
  }
  return { answers };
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

function isAuthoritativeAnswerAcknowledgement(
  response: unknown
): response is ControlPlaneAnswerAcknowledgement {
  return typeof response === "object"
    && response !== null
    && "answered" in response
    && response.answered === true
    && "interaction" in response;
}

function assertAnswerAcknowledgement(
  response: ControlPlaneAnswerAcknowledgement,
  projection: AgentRunnerControlPlaneProjection,
  expectedAnswers: Record<string, string>
): void {
  const interaction = response.interaction;
  if (
    interaction.status !== "answered"
    || interaction.kind !== "user_input"
    || interaction.interactionId !== projection.interaction_id
    || interaction.threadId !== projection.thread_id
    || interaction.turnId !== projection.turn_id
  ) {
    throw answerDeliveryInvalid("acknowledgement_identity_mismatch");
  }
  if (response.responseRedacted !== false || response.response === undefined) {
    throw answerDeliveryInvalid("acknowledgement_response_unverifiable");
  }
  if (!exactUserInputResponseMatches(response.response, expectedAnswers)) {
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
  if (!isPlainRecord(response) || JSON.stringify(Object.keys(response).sort()) !== JSON.stringify(["answers"])) {
    return false;
  }
  const answerMap = response.answers;
  if (!isPlainRecord(answerMap)) return false;
  const expectedIds = Object.keys(expectedAnswers).sort();
  const actualIds = Object.keys(answerMap).sort();
  if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) return false;
  for (const questionId of expectedIds) {
    const entry = answerMap[questionId];
    if (!isPlainRecord(entry) || JSON.stringify(Object.keys(entry).sort()) !== JSON.stringify(["answers"])) {
      return false;
    }
    if (!Array.isArray(entry.answers) || entry.answers.length !== 1 || entry.answers[0] !== expectedAnswers[questionId]) {
      return false;
    }
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResolvedAnswerDeliveryEvidence(evidence: AnswerDeliveryEvidence): boolean {
  return evidence === "answered_conflict"
    || evidence === "answered_unverifiable"
    || evidence === "auto_declined"
    || evidence === "expired"
    || evidence === "failed"
    || evidence === "orphaned_after_app_server_exit";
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

function answerDeliveryInvalid(reason: string): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Answer delivery metadata is malformed or does not match the selected interaction.",
    { diagnostics: { category: "answer_delivery", reason } }
  );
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

function buildSubmittedObservation(
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  operation: ControlPlaneOperation
): SubmittedDelegationRun {
  return {
    repoId: selected.repoId,
    runId: selected.runId,
    root: selected.root,
    run: selected.run,
    status,
    operation
  };
}

async function connectHealthyAdapter(adapter: CodexControlPlaneAdapter): Promise<void> {
  await adapter.connect();
  const health = await adapter.health();
  if (health.overallStatus === "broken") {
    throw controlPlaneCallFailed("health", "Codex control plane is not healthy.");
  }
}

async function readReadyPreflight(adapter: CodexControlPlaneAdapter) {
  const preflight = await adapter.preflight();
  if (!preflight.ok || !["ok", "ready", "warning"].includes(preflight.status)) {
    throw controlPlaneCallFailed("preflight", "Codex control-plane repository preflight is not ready.");
  }
  return preflight;
}

async function updateControlPlaneState(
  store: ControlPlaneStateStore,
  current: AgentRunnerControlPlaneState,
  patch: {
    operation_id?: string | null;
    project_id?: string | null;
    last_external_status?: ControlPlaneOperation["status"] | null;
  }
): Promise<AgentRunnerControlPlaneState> {
  const operationId = patch.operation_id === undefined ? current.operation_id : patch.operation_id;
  const projectId = patch.project_id === undefined ? current.project_id : patch.project_id;
  const lastExternalStatus = patch.last_external_status === undefined
    ? current.last_external_status
    : patch.last_external_status;
  if (
    operationId === current.operation_id
    && projectId === current.project_id
    && lastExternalStatus === current.last_external_status
  ) {
    return current;
  }
  return store.update({
    repo_id: current.repo_id,
    run_id: current.run_id,
    operation_id: operationId,
    project_id: projectId,
    last_external_status: lastExternalStatus
  });
}

function bindingFromState(
  state: AgentRunnerControlPlaneState,
  projectIdOverride?: string
): SubmittedOperationBinding {
  const projectId = state.project_id ?? projectIdOverride;
  if (state.operation_id === null || projectId === undefined) {
    throw controlPlaneBindingMissing();
  }
  return {
    operationId: state.operation_id,
    clientRequestId: state.client_request_id,
    projectId,
    completionRecorded: false
  };
}

function assertSubmittedOperation(
  operation: ControlPlaneOperation,
  repoId: string,
  runId: string,
  projectId: string
): void {
  if (
    operation.clientRequestId !== `gpt-repo:${repoId}:${runId}`
    || operation.operationType !== "start_chat"
    || operation.operationId.length === 0
    || operation.projectId === null
    || operation.projectId !== projectId
  ) {
    throw operation.projectId !== projectId || operation.projectId === null
      ? controlPlaneResponseInvalid("project_identity")
      : controlPlaneOperationIdentityInvalid();
  }
}

function assertStartAttempt(attempt: AgentRunnerAttempt, repoId: string, runId: string): void {
  const parsed = AgentRunnerAttemptSchema.safeParse(attempt);
  if (
    !parsed.success
    || parsed.data.repo_id !== repoId
    || parsed.data.run_id !== runId
    || parsed.data.provider !== "codex_app_server"
    || parsed.data.operation !== "start"
    || parsed.data.turn_index !== 0
  ) {
    throw new RepoReaderError(
      "RUNNER_INTERACTION_INVALID",
      "Runner attempt is not a valid codex start checkpoint."
    );
  }
}

async function readBoundOperation(
  adapter: CodexControlPlaneAdapter,
  binding: SubmittedOperationBinding
): Promise<ControlPlaneOperation> {
  const operation = await adapter.getStatus(binding.operationId);
  if (
    operation.clientRequestId !== binding.clientRequestId
    || operation.operationType !== "start_chat"
    || operation.projectId === null
    || operation.projectId !== binding.projectId
  ) {
    throw controlPlaneOperationIdentityInvalid();
  }
  return operation;
}

function parseTimestamp(value: string | null): number | undefined {
  if (value === null) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

async function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Wait for an upstream polling recommendation in bounded slices, re-running the
 * caller's idle hook between them. A recommendation longer than one slice can
 * therefore never suspend lease liveness, and a stop request ends the wait at
 * the next slice boundary. No upstream call is made here.
 */
async function waitForRecommendedPoll(
  milliseconds: number,
  signal: AbortSignal,
  onIdle: (() => Promise<void>) | undefined
): Promise<void> {
  const deadline = Date.now() + milliseconds;
  while (!signal.aborted) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return;
    await sleepUntil(Math.min(remainingMs, POLL_IDLE_SLICE_MS), signal);
    if (signal.aborted) return;
    await onIdle?.();
  }
}

function assertEligibleRun(
  input: DelegationRunSelectionInput,
  run: DelegationRunRecord
): asserts run is DelegationV3RunRecord {
  if (run.repo_id !== input.repoId) {
    throw policyBlocked(
      "repository_identity_mismatch",
      "Delegation run repository identity does not match the requested repository."
    );
  }
  if (run.run_id !== input.runId) {
    throw policyBlocked("run_identity_mismatch", "Delegation run identity does not match the requested run.");
  }
  if (run.manifest.schema_version !== 3) {
    throw policyBlocked(
      "legacy_manifest",
      "Only Delegation v3 runs can be selected by the Codex app-server consumer."
    );
  }

  const requestedRunner = run.manifest.task.runner;
  if (requestedRunner.mode !== "queued") {
    throw policyBlocked(
      "manual_run",
      "Only queued Delegation runs can be selected by the Codex app-server consumer."
    );
  }
  if (requestedRunner.requested_runner !== "codex_app_server") {
    throw policyBlocked("unsupported_runner", "Delegation run requested runner is not codex_app_server.");
  }
  if (run.runner.mode !== "queued" || run.runner.requested_runner !== "codex_app_server") {
    throw policyBlocked(
      "unsupported_runner",
      "Delegation run runner metadata is not bound to codex_app_server queued execution."
    );
  }
}

function assertStatusBinding(
  input: DelegationRunSelectionInput,
  run: DelegationV3RunRecord,
  status: AgentRunnerStatus
): void {
  if (status.repo_id !== input.repoId || status.run_id !== input.runId || status.runner !== "codex_app_server") {
    throw policyBlocked(
      "status_identity_mismatch",
      "Existing runner status is not bound to the selected Delegation v3 run."
    );
  }
  if (
    status.manifest_version !== 3
    || status.review_requirement !== run.manifest.review_requirement
    || status.prompt_path !== run.prompt_path
    || status.result_json_path !== run.result_json_path
    || status.legacy_result_path !== undefined
  ) {
    throw policyBlocked(
      "status_binding_mismatch",
      "Existing runner status is not bound to the selected Delegation v3 run."
    );
  }
}

function policyBlocked(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_POLICY_BLOCKED", message, { diagnostics: { reason } });
}

function buildClaimedStatus(
  selected: EligibleDelegationRun,
  existingStatus: AgentRunnerStatus | undefined,
  timestamp: string
) {
  const baseStatus = existingStatus ?? {
    schema_version: 2 as const,
    manifest_version: 3 as const,
    review_requirement: selected.run.manifest.schema_version === 3
      ? selected.run.manifest.review_requirement
      : "technical_only" as const,
    repo_id: selected.repoId,
    run_id: selected.runId,
    runner: "codex_app_server" as const,
    status: "pending" as const,
    revision: 0,
    started_at: null,
    updated_at: timestamp,
    completed_at: null,
    prompt_path: selected.run.prompt_path,
    result_json_path: selected.run.result_json_path,
    result_found: false,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    validation: { status: "missing" as const, profile: null, artifact_path: null },
    commit: { attempted: false, allowed: false, status: "skipped" as const, commit_sha: null },
    warnings: []
  };

  return {
    ...baseStatus,
    schema_version: 2 as const,
    manifest_version: 3 as const,
    review_requirement: selected.run.manifest.schema_version === 3
      ? selected.run.manifest.review_requirement
      : "technical_only" as const,
    repo_id: selected.repoId,
    run_id: selected.runId,
    runner: "codex_app_server" as const,
    status: "claimed" as const,
    revision: existingStatus === undefined ? 1 : existingStatus.revision + 1,
    started_at: existingStatus?.started_at ?? timestamp,
    updated_at: timestamp,
    completed_at: null,
    prompt_path: selected.run.prompt_path,
    result_json_path: selected.run.result_json_path
  };
}

function lockActive(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_LOCK_ACTIVE", message, { diagnostics: { reason } });
}

function controlPlaneBindingMissing(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_NOT_FOUND",
    "No durable control-plane operation is bound to the Delegation run.",
    { diagnostics: { category: "operation_binding" } }
  );
}

function inconsistentStartAttempt(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_INTERACTION_INVALID",
    "Settled start attempt has no durable control-plane operation binding."
  );
}

function ownershipKey(repoId: string, runId: string): string {
  return JSON.stringify([repoId, runId]);
}

function buildRunningStatus(status: AgentRunnerStatus, timestamp: string) {
  return {
    ...status,
    status: "running" as const,
    revision: status.revision + 1,
    updated_at: timestamp,
    completed_at: null
  };
}

function buildObservedLifecycleStatus(
  status: AgentRunnerStatus,
  statusValue: "awaiting_input" | "failed" | "canceled",
  timestamp: string
) {
  return {
    ...status,
    status: statusValue,
    revision: status.revision + 1,
    updated_at: timestamp,
    completed_at: statusValue === "awaiting_input" ? null : timestamp
  };
}

function controlPlaneStateSummary(operation: ControlPlaneOperation): string {
  return `control_plane_status=${operation.status}`;
}

function controlPlaneCallFailed(category: "health" | "preflight", message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", message, {
    retryable: true,
    diagnostics: { category }
  });
}

function controlPlaneResponseInvalid(category: "project_identity"): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a project identity that does not match preflight.",
    { diagnostics: { category } }
  );
}

function controlPlaneOperationIdentityInvalid(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned an operation identity that does not match its bound submission.",
    { diagnostics: { category: "operation_identity" } }
  );
}

function pendingInteractionObservationInvalid(reason: PendingInteractionRejectionReason): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a pending interaction that cannot be bound to the selected run.",
    { diagnostics: { category: "pending_interaction", reason } }
  );
}

function pendingInteractionProjectionInvalid(reason: string): RepoReaderError {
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

function awaitingInputRecoveryInvalid(reason: string): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Awaiting-input recovery observed an upstream state that cannot authoritatively resume execution.",
    { diagnostics: { category: "awaiting_input_recovery", reason } }
  );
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

function controlPlaneOperationStatusInvalid(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned an unsupported operation status.",
    { diagnostics: { category: "schema", field: "status" } }
  );
}

function lifecycleEvidenceInvalid(message: string): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", message, {
    diagnostics: { category: "lifecycle_evidence" }
  });
}

function isRunnerLockLost(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_LOST";
}

function isRunnerLockActive(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_ACTIVE";
}
