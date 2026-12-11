import { hostname } from "node:os";
import {
  AgentRunnerAttemptSchema,
  TERMINAL_RUNNER_STATUSES,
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
import {
  CANCEL_UNRESOLVED_WARNING,
  CancelIntentStore,
  MAX_INTERRUPT_ATTEMPTS,
  type CancelIntentReason,
  type CancelIntentRecord
} from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { readResumeSourceBinding } from "../delegation/resume-source.js";
import { DelegationInteractionStore } from "../delegation/interaction-store.js";
import {
  DelegationRunStore,
  type DelegationRunRecord
} from "../delegation/run-store.js";
import { RunnerLockStore, type RunnerLockOwnership } from "../delegation/runner-lock-store.js";
import {
  advanceRecoveryEpisode,
  isRecoveryExpired,
  isRejectedGuidanceAction,
  observationEndsRecoveryEpisode,
  RUNNER_RECOVERY_EXHAUSTED,
  RUNNER_RECOVERY_GUIDANCE_REJECTED,
  transientRecoveryCode
} from "../delegation/recovery-policy.js";
import {
  accrueAttemptRuntime,
  attemptRuntimeChargeMs,
  CHARGEABLE_RUNTIME_STATUSES,
  reanchorAttemptRuntime
} from "../delegation/runtime-accounting.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { GitService } from "../services/git-service.js";
import { piBaselineDrift } from "../services/codex-review-evidence.js";
import { RootRegistry } from "../services/root-registry.js";
import { AgentRunRuntimeReader } from "../services/agent-run-runtime-reader.js";
import { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import { matchesBoundOperation, matchesSubmissionMode, runnerFor, statusBindingMismatch, type OperationBinding } from "./delegation-binding.js";
import { readPiStoppedGitEvidence } from "./git-evidence-finalizer.js";
import type {
  ControlPlaneAnswerAcknowledgement,
  ControlPlaneOperation,
  ControlPlanePendingInteraction,
  ControlPlanePendingInteractionStatus,
  ControlPlanePendingInteractions,
  ControlPlaneRunner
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
  /**
   * Bounded diagnostic codes observed while progressing this run. Always
   * codes, never paths or operator text.
   */
  warnings?: string[];
};

/** Terminal submission outcome with no upstream operation to observe. */
export type DelegationSubmissionStop = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  status: AgentRunnerStatus;
  submissionStopReason: "stopped" | "terminal";
};

export type DelegationSubmissionResult = SubmittedDelegationRun | DelegationSubmissionStop;

type SubmitRejectionCode = "CODEX_PROJECT_NOT_FOUND" | "INVALID_ARGUMENT";
type SubmissionRejectionCode = SubmitRejectionCode
  | "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
  | "PI_BASELINE_CHANGED_BEFORE_SUBMISSION";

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
  /** Injected clock for budget arithmetic and every store this consumer owns. */
  now?: () => Date;
};

/**
 * Longest part of an upstream polling recommendation that may pass without
 * re-running the caller's idle hook. Slicing keeps a lease heartbeat, and the
 * detection of a takeover, independent of the recommended wait length.
 */
export const POLL_IDLE_SLICE_MS = 1_000;
const MAX_PI_TIMEOUT_SECONDS = 7_200;

type DelegationV3RunRecord = DelegationRunRecord & {
  manifest: DelegationRunManifestV3;
};

type SubmittedOperationBinding = OperationBinding & {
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

type LifecycleStatusValue = "awaiting_input" | "failed" | "canceled" | "timed_out";

type LifecycleEventType = "input_requested" | "failed" | "canceled" | "timed_out";

/** A run plus the bounded upstream summary an observed transition carries. */
type LifecycleSubject = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  status: AgentRunnerStatus;
  summary?: string;
};

/** The durable identity one recovery episode is recorded under. */
type RecoveryEpisodeTarget = Pick<EligibleDelegationRun, "repoId" | "runId" | "root" | "run"> & {
  /**
   * The run's own start instant, when the caller already read the status. A
   * first-contact failure may create the attempt checkpoint itself, and that
   * checkpoint must carry the same start so the runtime budget stays anchored
   * to the run instead of the retry that observed the outage.
   */
  startedAt?: string | undefined;
};

/**
 * The local terminal a recorded stop reason claims when the upstream turn ends
 * as `interrupted`. The reason decides, so a budget stop never reads as an
 * operator cancellation and the reverse.
 */
const STOP_INTENT_STATUS: Record<CancelIntentReason, "canceled" | "timed_out"> = {
  cancel_requested: "canceled",
  runtime_budget_exhausted: "timed_out"
};

export class DelegationConsumer {
  private readonly registry: RootRegistry;
  private readonly controlPlane: DelegationConsumerOptions["controlPlane"];
  private readonly now: () => Date;
  private readonly ownedRunKeys = new Set<string>();
  private readonly ownedRunLeases = new Map<string, RunnerLockOwnership>();
  private readonly submittedOperationBindings = new Map<string, SubmittedOperationBinding>();

  constructor(options: DelegationConsumerOptions) {
    this.registry = options.registry;
    this.controlPlane = options.controlPlane;
    this.now = options.now ?? (() => new Date());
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
          if (TERMINAL_RUNNER_STATUSES.has(observedStatus.status)) {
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
        if (TERMINAL_RUNNER_STATUSES.has(existingStatus.status)) {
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

  async submitClaimed(input: DelegationRunSelectionInput): Promise<DelegationSubmissionResult> {
    if (!this.ownedRunKeys.has(ownershipKey(input.repoId, input.runId))) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }

    const selected = await this.selectStatic(input);
    await this.ensureRecoveryLease(selected);
    const current = await this.readSelectedStatus(selected, true);
    const existingStatus = current.existingStatus;
    if (existingStatus === undefined || existingStatus.status !== "claimed") {
      if (existingStatus !== undefined && TERMINAL_RUNNER_STATUSES.has(existingStatus.status)) {
        throw policyBlocked(
          "terminal_status",
          "Delegation run cannot be submitted because its existing runner status is terminal."
        );
      }
      throw lockActive("existing_active_state", "Delegation run is not in the claimed state.");
    }
    return await this.reconcileAndConsume(current, existingStatus, true, input);
  }

  /** Reconcile a claimed, running, or interaction-waiting run after a consumer restart. */
  async reconcileSubmission(input: DelegationRunSelectionInput): Promise<DelegationSubmissionResult> {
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
      if (TERMINAL_RUNNER_STATUSES.has(existingStatus.status)) {
        throw policyBlocked("terminal_status", "Delegation run is not eligible for submission reconciliation.");
      }
      if (!["claimed", "running", "awaiting_input"].includes(existingStatus.status)) {
        throw lockActive("existing_active_state", "Delegation run is not eligible for submission reconciliation.");
      }

      // A recorded stop intent outranks the answer round trip: the run must not
      // be diverted into the answer path, so it falls through to reconciliation
      // and polling until the stop is delivered and observed.
      if (
        existingStatus.status === "awaiting_input"
        && await this.loadStopIntent(current.repoId, current.runId) === undefined
        && await this.remainingRuntimeMs(current, existingStatus) !== 0
        && await this.hasPendingAnswerRecovery(current, input)
      ) {
        return await this.consumePendingReply(input);
      }

      const submitted = await this.reconcileAndConsume(
        current,
        existingStatus,
        existingStatus.status !== "awaiting_input",
        input
      );
      return submitted;
    } catch (error) {
      if (isRunnerLockActive(error)) {
        // Preserve the historical terminal-policy error for callers that
        // encounter a foreign lease. This read only classifies the failure;
        // no lifecycle or recovery mutation is permitted without ownership.
        const observed = await this.readSelectedStatus(selected, true).catch(() => undefined);
        if (observed?.existingStatus !== undefined && TERMINAL_RUNNER_STATUSES.has(observed.existingStatus.status)) {
          throw policyBlocked("terminal_status", "Delegation run is not eligible for submission reconciliation.");
        }
      }
      if (acquiredLease && !hadLease) await this.releaseLeaseQuietly(selected);
      throw error;
    }
  }

  /**
   * The shared tail of both submission entrypoints: reconcile the owned run and
   * consume its pending reply, under the durable recovery episode. A transient
   * control-plane failure records exactly one bounded recovery attempt and is
   * then rethrown unchanged, so the caller's classification, the run's durable
   * state, and the admission keep their existing behavior.
   */
  private async reconcileAndConsume(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus,
    allowSubmit: boolean,
    input: DelegationRunSelectionInput
  ): Promise<DelegationSubmissionResult> {
    try {
      const submitted = await this.reconcileOwnedSubmission(selected, status, allowSubmit);
      if ("submissionStopReason" in submitted) return submitted;
      return await this.consumePendingReply(input, submitted);
    } catch (error) {
      await this.recordRecoveryFailure({ ...selected, startedAt: status.started_at ?? undefined }, error);
      throw error;
    }
  }

  /**
   * The single terminal writer of a bounded recovery episode that expired
   * without authoritative evidence (Stage 7D). The run's current status is
   * spread forward at `revision + 1` with its terminal timestamp, and exactly
   * one `failed` event carries the bounded code; nothing else is touched. The
   * control-plane binding and the attempt record - including the expired
   * episode that justifies this decision - stay exactly as they were, so the
   * upstream operation stays observable and its id is never rewritten,
   * deleted, or replaced.
   *
   * Only a stored, expired episode, a durable control-plane identity, and a
   * non-terminal run reach this write, and it happens under a lease this
   * consumer owns. The identity is the whole requirement: a run whose first
   * contact failed has it and never earned an operation binding, and the same
   * expired window ends that run too - the outage outlived the documented
   * bound and there is no operation whose evidence could be missing. Anything
   * else - no episode, an unreadable deadline, no control-plane identity at
   * all, an already terminal run, or a foreign lease - returns `undefined` and
   * leaves the decision to the existing lifecycle writers.
   */
  async finalizeExhaustedRecovery(input: DelegationRunSelectionInput): Promise<AgentRunnerStatus | undefined> {
    const selected = await this.selectStatic(input);
    const attempt = await this.attemptsFor(selected.root).read(selected.repoId, selected.runId);
    if (attempt === undefined || attempt.recovery_attempts === 0) return undefined;
    if (!isRecoveryExpired(attempt, this.now())) return undefined;
    const state = await new ControlPlaneStateStore(selected.root).read(selected.repoId, selected.runId);
    // The durable identity is what the episode was recorded under. A null
    // `operation_id` is exactly the first-contact outage, whose binding was
    // never written: it is retained as it stands, like every other field.
    if (state === undefined) return undefined;

    const owned = await this.selectOwnedForSingleRun(input);
    const status = owned.existingStatus;
    if (status === undefined || TERMINAL_RUNNER_STATUSES.has(status.status)) return undefined;
    return await this.applyLifecycleStatus(
      {
        repoId: owned.repoId,
        runId: owned.runId,
        root: owned.root,
        run: owned.run,
        status,
        summary: RUNNER_RECOVERY_EXHAUSTED
      },
      "failed",
      "failed"
    );
  }

  /**
   * Record one bounded recovery attempt for a transient control-plane failure.
   * The episode's deadline is set by its first failure and preserved by every
   * later one, so a restart can neither extend nor reset the window. A failure
   * that is not a transient shape writes nothing at all.
   *
   * The normal submit path checkpoints the attempt only after health and
   * preflight succeed, so the first contact with a broken control plane would
   * otherwise leave no artifact to record the episode on. A missing checkpoint
   * is therefore created here first, on the run's own start when the caller
   * read it, exactly like the submit path would: the documented window, its
   * capped backoff, and its exhaustion terminal cover a first-contact outage
   * too, and the later `beginStart` keeps that start instead of re-anchoring
   * the runtime budget.
   *
   * Recording can never mask the failure it describes: the caller always
   * rethrows the original bounded error.
   */
  private async recordRecoveryFailure(target: RecoveryEpisodeTarget, error: unknown): Promise<void> {
    if (!(error instanceof RepoReaderError)) return;
    const code = transientRecoveryCode({
      code: error.code,
      retryable: error.retryable,
      diagnostics: error.diagnostics
    });
    if (code === undefined) return;
    const store = this.attemptsFor(target.root);
    try {
      const attempt = await store.read(target.repoId, target.runId)
        ?? await store.beginStart(target.repoId, target.runId, target.startedAt, runnerFor(target.run));
      await store.write({
        ...attempt,
        ...advanceRecoveryEpisode(attempt, { now: this.now(), code })
      });
    } catch {
      // A bounded write failure is not evidence about the upstream, so it never
      // replaces the transient failure this pass reports.
    }
  }

  /**
   * End the recovery episode after an upstream exchange that came back with a
   * live operation status. Every answer ends the episode except the app-server's
   * own death (`orphaned`, `unknown_after_app_server_exit`): that is the exact
   * condition an episode records, so its bounded window stays as evidence. A
   * run without an episode is left untouched, without a write.
   */
  private async settleRecoveryEpisode(
    target: RecoveryEpisodeTarget,
    status: ControlPlaneOperation["status"] | undefined
  ): Promise<void> {
    if (status !== undefined && !observationEndsRecoveryEpisode(status)) return;
    const store = this.attemptsFor(target.root);
    try {
      const attempt = await store.read(target.repoId, target.runId);
      if (attempt === undefined) return;
      if (
        attempt.recovery_attempts === 0
        && attempt.recovery_deadline_at === undefined
        && attempt.recovery_next_attempt_at === undefined
        && attempt.recovery_last_code === undefined
      ) {
        return;
      }
      await store.write({
        ...attempt,
        recovery_attempts: 0,
        recovery_deadline_at: undefined,
        recovery_next_attempt_at: undefined,
        recovery_last_code: undefined
      });
    } catch {
      // The successful observation already happened; a bounded write failure
      // never turns it into a failure of this pass.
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
      const operation = await this.readAndCacheOperation(adapter, context);
      return !TERMINAL_OPERATION_STATUSES.has(operation.status);
    } finally {
      await adapter.close();
    }
  }

  private async reconcileOwnedSubmission(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus,
    allowSubmit: boolean
  ): Promise<DelegationSubmissionResult> {
    const controlPlane = this.requireControlPlane();
    const stateStore = new ControlPlaneStateStore(selected.root);
    const attemptStore = this.attemptsFor(selected.root);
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
    // Pi checkpoints the request target before submit. Runtime accounting
    // alone is not evidence: it can start after a connection error.
    const mayHaveSubmitted = pi
      ? state?.project_id != null || state?.pi_cwd_submission === true
      : attempt !== undefined;
    let stopIntent = await this.loadStopIntent(selected.repoId, selected.runId);
    if (!hasOperationBinding && stopIntent === undefined && await this.remainingRuntimeMs(selected, status) === 0) {
      stopIntent = await this.requestRuntimeStop(selected);
    }
    if (stopIntent !== undefined && !hasOperationBinding && !mayHaveSubmitted) {
      return await this.closeStoppedUnboundRun(selected, status, stopIntent);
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
      const manifest = selected.run.manifest;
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

    const adapter = this.createAdapterFor(selected, controlPlane);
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
        if (state.project_id === null || state.last_external_status !== operation.status) {
          await this.refreshOwnedLease(selected);
          state = await stateStore.update(state.repo_id, state.run_id, {
            operation_id: operation.operationId,
            project_id: operation.projectId,
            last_external_status: operation.status
          });
        }
        await this.settleRecoveryEpisode(selected, operation.status);
        const guidance = guidanceWarning(operation.nextRecommendedAction);
        await attemptStore.settleStart(
          selected.repoId,
          selected.runId,
          status.started_at ?? undefined,
          runner
        );
        this.rememberBinding(selected.repoId, selected.runId, state);
        // A recorded stop is delivered for a live turn only: an upstream status
        // that is already terminal is exactly the evidence the stop was waiting
        // for, and it must reach the mapping path untouched.
        let stopped;
        if (!TERMINAL_OPERATION_STATUSES.has(operation.status)) {
          if (stopIntent === undefined && await this.remainingRuntimeMs(selected, status) === 0) {
            await this.requestRuntimeStop(selected, binding.operationId);
          }
          stopped = await this.attemptStopIntent(selected, operation, adapter);
        }
        const reconciled = await this.convergeLocalSubmission(selected, status, operation, adapter);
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
            projectId = state?.project_id ?? this.registry.get(selected.repoId).pi_project_id;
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
        return await this.closeRejectedSubmission(selected, status, error.code);
      }
      if (state === undefined) {
        throw controlPlaneBindingMissing();
      }
      if (pi && !mayHaveSubmitted) {
        const manifest = selected.run.manifest as DelegationRunManifestV3;
        const git = new GitService(selected.root);
        const [gitStatus, fingerprint, currentPathStates] = await Promise.all([
          git.status(), git.worktreeFingerprint(), git.pathStates(manifest.baseline.initial_changed_paths, true)
        ]);
        const changedPaths = piBaselineDrift(manifest, currentPathStates);
        if (gitStatus.head_sha !== manifest.baseline.head_sha
          || fingerprint !== manifest.baseline.worktree_fingerprint
          || changedPaths.length > 0) {
          return await this.closeRejectedSubmission(selected, status, "PI_BASELINE_CHANGED_BEFORE_SUBMISSION");
        }
        if (state.operation_type === "start_chat") {
          await this.refreshOwnedLease(selected);
          state = await stateStore.update(selected.repoId, selected.runId, projectId === undefined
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
          await this.refreshOwnedLease(selected);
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
      await attemptStore.beginStart(
        selected.repoId,
        selected.runId,
        status.started_at ?? undefined,
        runner
      );

      let operation;
      try {
        const piBudget = pi
          ? (await this.runtimeReaderFor(selected.root).read(selected.run, status, [])).effective_max_runtime_ms
          : null;
        const manifest = selected.run.manifest;
        operation = await adapter.submit(selected.runId, {
          resumeThreadId: state.resume_thread_id,
          threadName: pi
            ? generatedThreadName(manifest.schema_version === 3 ? manifest.title : undefined, selected.runId)
            : state.thread_name,
          model: selected.run.runner.model,
          reasoning_effort: selected.run.runner.reasoning_effort,
          piProjectId: pi ? projectId : undefined,
          timeout_seconds: piBudget === null ? undefined : Math.min(MAX_PI_TIMEOUT_SECONDS, Math.ceil(piBudget / 1_000)),
          provider: selected.run.runner.provider,
          model_id: selected.run.runner.model_id,
          thinking_level: selected.run.runner.thinking_level
        });
      } catch (error) {
        if (status.status !== "claimed" || !(error instanceof RepoReaderError)) throw error;
        const code = conclusiveSubmitRejection(error, runner, mayHaveSubmitted);
        if (code === undefined) throw error;
        const detail = error.diagnostics.upstream_message;
        return await this.closeRejectedSubmission(selected, status, code, pi && typeof detail === "string" ? detail : undefined);
      }
      assertSubmittedOperation(operation, selected.repoId, selected.runId, projectId, state);
      // The upstream answered with the operation it created, which is exactly
      // the evidence a recovery episode was waiting for.
      await this.settleRecoveryEpisode(selected, operation.status);

      state = await stateStore.bindSubmission({
        repo_id: state.repo_id,
        run_id: state.run_id,
        operation_id: operation.operationId,
        project_id: operation.projectId,
        last_external_status: operation.status
      });
      await attemptStore.settleStart(
        selected.repoId,
        selected.runId,
        status.started_at ?? undefined,
        runner
      );
      this.rememberBinding(selected.repoId, selected.runId, state);
      // The convergence is awaited before the `finally` closes the adapter. A
      // submission promise returned without `await` from inside that window can
      // reject while the close is still in flight, which is reported as an
      // unhandled rejection and, under Node's default policy, ends the process.
      return await this.convergeLocalSubmission(selected, status, operation, adapter);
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
      const operation = await this.readAndCacheOperation(adapter, context);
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
    // A recorded stop intent outranks the answer round trip for this run: no
    // answer intent artifact is created and no answer is delivered. The run
    // falls through to observation so the stop can still be delivered and
    // observed to terminal.
    if (await this.loadStopIntent(input.repoId, input.runId) !== undefined) {
      return fallback ?? await this.observeAndMapSubmitted(input);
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
      let operation = await this.readAndCacheOperation(adapter, context);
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
      await this.cacheExternalStatus(context.selected, operation);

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
      const operation = await this.readAndCacheOperation(adapter, context);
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
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    let observations = 0;
    let status = context.status;
    let operation: ControlPlaneOperation;
    /** Bounded code for observed guidance the runner records but never executes. */
    let guidance: string | undefined;
    // The intent is re-read before every wait, so a stop recorded while this
    // poll was already running is honored at the next safe point.
    const initialIntent = await this.loadStopIntent(context.selected.repoId, context.selected.runId);
    let stopWarnings = initialIntent?.state === "unresolved" ? [CANCEL_UNRESOLVED_WARNING] : undefined;

    try {
      await connectHealthyAdapter(adapter);
      operation = await this.readAndCacheOperation(adapter, context);
      await this.settleRecoveryEpisode(context.selected, operation.status);
      guidance = guidanceWarning(operation.nextRecommendedAction) ?? guidance;
      observations += 1;
      await this.accrueRuntimeCharge(context.selected, status);

      let mapped = await this.mapObservedOperation(
        buildSubmittedObservation(context.selected, status, operation),
        adapter
      );
      let observed = mapped.observed;
      status = observed.status;

      const finish = (stopReason: DelegationPollStopReason): PolledDelegationRun => {
        // The stop code and the guidance code are distinct bounded constants,
        // so their union needs no deduplication.
        const warnings = (stopWarnings === undefined ? [] : [...stopWarnings])
          .concat(guidance === undefined ? [] : [guidance]);
        return {
          ...observed,
          stopReason,
          observations,
          ...(warnings.length === 0 ? {} : { warnings })
        };
      };

      if (mapped.stopReason !== undefined) {
        return finish(mapped.stopReason);
      }

      while (true) {
        if (options.signal?.aborted) {
          return finish("stop_requested");
        }
        const remainingMs = await this.remainingRuntimeMs(context.selected, status);
        if (!operation.pollRecommended && remainingMs !== 0) {
          return finish("poll_not_recommended");
        }
        if (remainingMs === 0 && await this.loadStopIntent(context.selected.repoId, context.selected.runId) === undefined) {
          await this.requestRuntimeStop(context.selected, context.binding.operationId);
        }

        // The stop is delivered before the wait, never after it: a long upstream
        // recommendation must not postpone the bounded interrupt this intent is
        // allowed to send. An acknowledged or unresolved intent sends nothing.
        const attemptedStopIntent = await this.attemptStopIntent(context.selected, operation, adapter);
        stopWarnings = attemptedStopIntent?.state === "unresolved" ? [CANCEL_UNRESOLVED_WARNING] : undefined;
        if (remainingMs === 0 && (attemptedStopIntent?.state !== "requested" || !operation.pollRecommended)) {
          return finish("runtime_budget_exhausted");
        }
        const recommendedDelayMs = operation.recommendedPollAfterSeconds * 1_000;
        const delayMs = remainingMs === null || remainingMs === 0
          ? recommendedDelayMs
          : Math.min(recommendedDelayMs, remainingMs);
        // The durable runtime checkpoint and lease liveness both run before the
        // wait: a long recommendation must neither lose the runtime it already
        // consumed nor starve the caller's heartbeat.
        await this.accrueRuntimeCharge(context.selected, status);
        await options.onIdle?.();
        if (options.signal?.aborted) {
          return finish("stop_requested");
        }
        if (delayMs > 0) {
          if (options.signal === undefined) {
            await delay(delayMs);
          } else {
            await waitForRecommendedPoll(delayMs, options.signal, options.onIdle);
          }
        }
        if (options.signal?.aborted) {
          return finish("stop_requested");
        }
        operation = await this.readAndCacheOperation(adapter, context);
        await this.settleRecoveryEpisode(context.selected, operation.status);
        guidance = guidanceWarning(operation.nextRecommendedAction) ?? guidance;
        observations += 1;
        await this.accrueRuntimeCharge(context.selected, status);
        mapped = await this.mapObservedOperation(
          buildSubmittedObservation(context.selected, status, operation),
          adapter
        );
        observed = mapped.observed;
        status = observed.status;
        if (mapped.stopReason !== undefined) {
          return finish(mapped.stopReason);
        }
      }
    } catch (error) {
      await this.recordRecoveryFailure(
        { ...context.selected, startedAt: context.status.started_at ?? undefined },
        error
      );
      throw error;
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
    if (persisted !== undefined) assertSubmissionMode(selected, persisted);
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
      runner: runnerFor(selected.run),
      repository: { repoId: selected.repoId, root: selected.root },
      ...(controlPlane.callTimeoutMs === undefined
        ? {}
        : { callTimeoutMs: controlPlane.callTimeoutMs })
    });
  }

  /** Attempt store bound to this consumer's clock: one clock for all budget math. */
  private attemptsFor(root: string): DelegationAttemptStore {
    return new DelegationAttemptStore(root, this.now);
  }

  /** The budget reader the public status path uses; the daemon reuses it verbatim. */
  private runtimeReaderFor(root: string): AgentRunRuntimeReader {
    return new AgentRunRuntimeReader(root, { now: this.now });
  }

  /**
   * Remaining runtime for one run, derived through the same reader as the
   * public status path so no second budget formula exists.
   */
  private async remainingRuntimeMs(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus
  ): Promise<number | null> {
    const budget = await this.runtimeReaderFor(selected.root).read(selected.run, status, []);
    return budget.remaining_runtime_ms;
  }

  /**
   * Checkpoint the runtime charged since the attempt's last anchor. Only
   * statuses whose wall-clock intervals are charged accrue. The cap is what is
   * left *before* the unpersisted interval, so charging that interval can never
   * exceed the budget and can never reopen budget it already consumed.
   */
  private async accrueRuntimeCharge(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus
  ): Promise<void> {
    if (CHARGEABLE_RUNTIME_STATUSES[status.status] !== true) return;
    const attemptStore = this.attemptsFor(selected.root);
    const attempt = await attemptStore.read(selected.repoId, selected.runId);
    if (attempt === undefined) return;

    const now = this.now();
    const budget = await this.runtimeReaderFor(selected.root).read(selected.run, status, []);
    const unchargedMs = attemptRuntimeChargeMs(attempt, now.getTime()) - attempt.runtime_active_ms;
    const remainingBeforeMs = budget.effective_max_runtime_ms === null
      ? null
      : Math.max(0, budget.effective_max_runtime_ms - (budget.active_runtime_ms - unchargedMs));
    await accrueAttemptRuntime(attemptStore, selected.repoId, selected.runId, {
      now,
      remainingMs: remainingBeforeMs
    });
  }

  private async projectWaitingForUserInput(
    observed: SubmittedDelegationRun,
    adapter: CodexControlPlaneAdapter
  ): Promise<SubmittedDelegationRun> {
    if (observed.operation.runner === "pi_rpc" || observed.operation.status === "waiting_for_approval") {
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
      observed.run,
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
    const runtime = await this.runtimeReaderFor(observed.root).read(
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
    await this.refreshOwnedLeaseForObservation(observed);
    const session = await interactionStore.writeSession(input);
    // The checkpoint now carries the attempt's charge. Reset the attempt's
    // accumulator at the same boundary so the interval is never counted in both
    // places, and anchor it here so the parked interval stays uncharged.
    await reanchorAttemptRuntime(this.attemptsFor(observed.root), observed.repoId, observed.runId, {
      now: this.now(),
      absorbed: true
    });
    return session;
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
        return { observed };
      case "started":
      case "running":
      case "first_message_received":
        if (observed.status.status === "awaiting_input") {
          const resumed = await this.mapAwaitingInputToRunning(observed);
          return { observed: resumed };
        }
        return { observed };
      case "waiting_for_approval":
        throw pendingInteractionProjectionInvalid("unsupported_type");
      case "waiting_for_user_input": {
        const mapped = await this.projectWaitingForUserInput(observed, adapter);
        return { observed: mapped, stopReason: "awaiting_input" };
      }
      case "failed":
      case "aborted":
      case "orphaned":
      case "unknown_after_app_server_exit":
        {
          const mapped = await this.mapObservedLifecycle(observed, "failed", "failed");
          return { observed: mapped, stopReason: "failed" };
        }
      case "interrupted": {
        // The upstream turn was interrupted, so the recorded stop reason decides
        // which terminal the run records. With no intent this stays the
        // historical cancellation mapping.
        const intent = await this.loadStopIntent(observed.repoId, observed.runId);
        const statusValue = intent === undefined ? "canceled" : STOP_INTENT_STATUS[intent.reason];
        const mapped = await this.mapObservedLifecycle(observed, statusValue, statusValue);
        return { observed: mapped, stopReason: "canceled" };
      }
      case "cancelled":
      case "canceled":
        {
          const mapped = await this.mapObservedLifecycle(observed, "canceled", "canceled");
          return { observed: mapped, stopReason: "canceled" };
        }
      case "completed": {
        const recoveringWaiting = observed.status.status === "awaiting_input";
        const reconciled = recoveringWaiting
          ? await this.mapAwaitingInputToRunning(observed, false)
          : observed;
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

  private async readAndCacheOperation(
    adapter: CodexControlPlaneAdapter,
    context: SubmittedObservationContext
  ): Promise<ControlPlaneOperation> {
    const operation = await readBoundOperation(adapter, context.binding);
    await this.cacheExternalStatus(context.selected, operation);
    return operation;
  }

  /** Record the identity-checked observation before local lifecycle or artifact processing. */
  private async cacheExternalStatus(
    selected: EligibleDelegationRun,
    operation: ControlPlaneOperation
  ): Promise<void> {
    const store = new ControlPlaneStateStore(selected.root);
    const current = await store.read(selected.repoId, selected.runId);
    if (current === undefined || current.operation_id !== operation.operationId
      || current.last_external_status === operation.status) return;
    await this.refreshOwnedLease(selected);
    await store.update(selected.repoId, selected.runId, {
      operation_id: operation.operationId,
      last_external_status: operation.status
    });
  }

  private async mapObservedLifecycle(
    observed: SubmittedDelegationRun,
    statusValue: LifecycleStatusValue,
    eventType: LifecycleEventType
  ): Promise<SubmittedDelegationRun> {
    const evidence = observed.operation.runner === "pi_rpc"
      ? await readPiStoppedGitEvidence(observed.root, observed.run)
      : undefined;
    if (evidence !== undefined) await this.refreshOwnedLeaseForObservation(observed);
    const status = await this.applyLifecycleStatus(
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
  private async applyLifecycleStatus(
    subject: LifecycleSubject,
    statusValue: LifecycleStatusValue,
    eventType: LifecycleEventType,
    evidence?: Awaited<ReturnType<typeof readPiStoppedGitEvidence>>
  ): Promise<AgentRunnerStatus> {
    const store = new DelegationRunStore(subject.root);
    if (TERMINAL_RUNNER_STATUSES.has(subject.status.status)) return subject.status;
    if (subject.status.status === statusValue) {
      if (subject.status.status === "awaiting_input") await this.refreshOwnedLease(subject);
      await store.appendEventIfAbsent({
        repo_id: subject.repoId,
        run_id: subject.runId,
        event_type: eventType
      });
      return subject.status;
    }
    const timestamp = new Date().toISOString();
    if (subject.status.status === "awaiting_input") await this.refreshOwnedLease(subject);
    const lifecycle = buildObservedLifecycleStatus(subject.status, statusValue, timestamp);
    const status = await store.writeStatus(evidence === undefined ? lifecycle : {
      ...lifecycle,
      ...evidence.fields,
      warnings: [...new Set([...lifecycle.warnings, ...evidence.warnings])]
    });
    if (subject.status.status === "awaiting_input") await this.refreshOwnedLease(subject);
    await store.appendEventIfAbsent({
      repo_id: subject.repoId,
      run_id: subject.runId,
      event_type: eventType,
      timestamp,
      ...(subject.summary === undefined ? {} : { summary: subject.summary })
    });
    return status;
  }

  private async closeRejectedSubmission(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus,
    code: SubmissionRejectionCode,
    detail?: string
  ): Promise<DelegationSubmissionStop> {
    const intent = await this.loadStopIntent(selected.repoId, selected.runId);
    if (intent !== undefined) return await this.closeStoppedUnboundRun(selected, status, intent);
    const subject = { repoId: selected.repoId, runId: selected.runId, root: selected.root, run: selected.run, status };
    const summary = detail ? `${code}: ${detail}` : code;
    const failed = await this.applyLifecycleStatus({ ...subject, summary }, "failed", "failed");
    return { ...subject, status: failed, submissionStopReason: "terminal" };
  }

  /** Close a recorded stop once local or upstream evidence rules out an operation. */
  private async closeStoppedUnboundRun(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus,
    intent: CancelIntentRecord
  ): Promise<DelegationSubmissionStop> {
    const statusValue = STOP_INTENT_STATUS[intent.reason];
    // First writer wins: this repairs an artifact that vanished between the read
    // and this write, and is a byte-identical no-op for the one already read.
    await new CancelIntentStore(selected.root, this.now).requestCancel({
      repoId: selected.repoId,
      runId: selected.runId,
      reason: intent.reason,
      operationId: intent.operation_id,
      singleAttempt: intent.single_attempt
    });
    const written = await this.applyLifecycleStatus(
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

  /**
   * The durable stop intent for one run, if any. It is re-read at every poll
   * boundary so a stop requested while the run was waiting is honored.
   */
  private async loadStopIntent(repoId: string, runId: string): Promise<CancelIntentRecord | undefined> {
    return await new CancelIntentStore(this.registry.get(repoId).root, this.now).read(repoId, runId);
  }

  private async requestRuntimeStop(selected: EligibleDelegationRun, operationId?: string): Promise<CancelIntentRecord> {
    await this.refreshOwnedLease(selected);
    return await new CancelIntentStore(selected.root, this.now).requestCancel({
      repoId: selected.repoId,
      runId: selected.runId,
      reason: "runtime_budget_exhausted",
      operationId,
      singleAttempt: true
    });
  }

  /**
   * Deliver a recorded stop to the bound upstream turn. One bounded attempt is
   * charged before the call and the acknowledgement persisted after it: an
   * acknowledgement is transport evidence, never termination. A failed delivery
   * keeps the run observed. An automatic budget stop permits one dispatch;
   * other intents retain `MAX_INTERRUPT_ATTEMPTS`. Once the limit is reached
   * without acknowledgement, the intent becomes `unresolved` and never sends again.
   */
  private async attemptStopIntent(
    selected: EligibleDelegationRun,
    operation: ControlPlaneOperation,
    adapter: CodexControlPlaneAdapter
  ): Promise<CancelIntentRecord | undefined> {
    const store = new CancelIntentStore(selected.root, this.now);
    const intent = await store.read(selected.repoId, selected.runId);
    if (intent === undefined || intent.state !== "requested") return intent;
    await this.refreshOwnedLease(selected);
    const maxAttempts = intent.single_attempt ? 1 : MAX_INTERRUPT_ATTEMPTS;
    if (intent.interrupt_attempts >= maxAttempts) {
      return await store.markUnresolved(selected.repoId, selected.runId);
    }
    let target;
    if (intent.single_attempt && operation.runner === "codex_app_server") {
      // Without explicit IDs Plane may interrupt a newer turn on the same
      // thread. Wait for the observed operation to name its own turn.
      if (operation.threadId === null || operation.turnId === null) return intent;
      target = { threadId: operation.threadId, turnId: operation.turnId };
    }
    const attempted = await store.recordInterruptAttempt(selected.repoId, selected.runId);
    try {
      const acknowledgement = await adapter.interrupt(operation.operationId, target);
      if (acknowledgement.status !== "failed") {
        return await store.markAcknowledged(selected.repoId, selected.runId, {
          commandId: acknowledgement.commandId
        });
      }
    } catch {
      // A rejected, unsupported, or unanswered interrupt says nothing about the
      // upstream turn: the run stays observed either way.
    }
    return attempted.interrupt_attempts >= maxAttempts
      ? await store.markUnresolved(selected.repoId, selected.runId)
      : attempted;
  }

  private async mapAwaitingInputToRunning(
    observed: SubmittedDelegationRun,
    appendResumeEvent = true
  ): Promise<SubmittedDelegationRun> {
    if (observed.status.status !== "awaiting_input") return observed;
    const timestamp = new Date().toISOString();
    await this.refreshOwnedLeaseForObservation(observed);
    // The interval this run spent parked is never charged: moving the attempt's
    // anchor to the resume boundary keeps it out of the next accrual while
    // preserving everything already charged.
    await reanchorAttemptRuntime(
      this.attemptsFor(observed.root),
      observed.repoId,
      observed.runId,
      { now: this.now() }
    );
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
        selected.run,
        existingStatus
      );
      if (TERMINAL_RUNNER_STATUSES.has(existingStatus.status) && !allowTerminal) {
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
  if (adapter.runner === "pi_rpc") return;
  const health = await adapter.health();
  if (health.overallStatus === "broken") {
    throw controlPlaneCallFailed("health", "Codex control plane is not healthy.");
  }
}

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
    operationType: state.operation_type,
    ...(state.resume_thread_id === undefined ? {} : { resumeThreadId: state.resume_thread_id }),
    completionRecorded: false
  };
}

function generatedThreadName(title: string | undefined, runId: string): string {
  // eslint-disable-next-line no-control-regex -- Display a single-line title without any control characters.
  const safeTitle = redactSensitiveText(title ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160);
  const timestamp = runId.slice(0, 10) + " " + runId.slice(11, 13) + ":" + runId.slice(13, 15) + ":" + runId.slice(15, 17) + "Z";
  return (safeTitle || "Delegation task") + " [" + timestamp + "]";
}

function assertSubmissionMode(selected: EligibleDelegationRun, state: AgentRunnerControlPlaneState): void {
  if (!matchesSubmissionMode(selected.run, state)) {
    throw controlPlaneOperationIdentityInvalid();
  }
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
    operation.clientRequestId !== `gpt-repo:${repoId}:${runId}`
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

async function readBoundOperation(
  adapter: CodexControlPlaneAdapter,
  binding: SubmittedOperationBinding
): Promise<ControlPlaneOperation> {
  const operation = await adapter.getStatus(binding.operationId);
  if (!matchesBoundOperation(operation, binding)) {
    throw controlPlaneOperationIdentityInvalid();
  }
  return operation;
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
  if (requestedRunner.requested_runner !== "codex_app_server" && requestedRunner.requested_runner !== "pi_rpc") {
    throw policyBlocked("unsupported_runner", "Delegation run requested runner is not supported.");
  }
}

function assertStatusBinding(
  input: DelegationRunSelectionInput,
  run: DelegationRunRecord,
  status: AgentRunnerStatus
): void {
  const mismatch = statusBindingMismatch(input, run, status);
  if (mismatch) {
    throw policyBlocked(mismatch, "Existing runner status is not bound to the selected Delegation v3 run.");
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
    runner: runnerFor(selected.run),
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
    runner: runnerFor(selected.run),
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
  statusValue: LifecycleStatusValue,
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
  const status = `control_plane_status=${operation.status}`;
  return operation.runner === "pi_rpc" && operation.status === "failed" && operation.lastError
    ? `${status}: ${operation.lastError}` : status;
}

/**
 * Bounded code for upstream guidance, or `undefined` when the action is one of
 * the passive observation actions the runner may pace itself by. Guidance is
 * never executed: an unrecognized or repair-shaped action is reported as a
 * bounded warning code and nothing else happens.
 */
function guidanceWarning(action: string): string | undefined {
  return isRejectedGuidanceAction(action) ? RUNNER_RECOVERY_GUIDANCE_REJECTED : undefined;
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
