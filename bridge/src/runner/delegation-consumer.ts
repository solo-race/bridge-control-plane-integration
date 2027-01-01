import { serviceEvent } from "../runtime/telemetry.js";
import { ignoreArtifactReadError } from "../runtime/errors.js";
import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { isRunnerLockActive, lockActive } from "../delegation/runner-lock-store.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { isRecoveryExpired, RUNNER_RECOVERY_EXHAUSTED } from "../delegation/recovery-policy.js";
import type {
  ClaimedDelegationRun,
  DelegationConsumerOptions,
  DelegationPollOptions,
  DelegationRunSelectionInput,
  DelegationSubmissionResult,
  EligibleDelegationRun,
  PolledDelegationRun
} from "./delegation-consumer-types.js";
import { runnerFor } from "./delegation-binding.js";
import { assertSubmissionMode, ConsumerSession, policyBlocked } from "./delegation-session.js";
import { recoverProjectedPause } from "./delegation-interactions.js";
import { hasPendingAnswerRecovery, consumePendingReply } from "./delegation-answers.js";
import { reconcileOwnedSubmission } from "./delegation-submission.js";
import { pollSubmitted } from "./delegation-polling.js";
import { applyLifecycleStatus } from "./delegation-lifecycle.js";
import { recordRecoveryFailure, settleRecoveryEpisode, loadStopIntent } from "./delegation-recovery.js";

export class DelegationConsumer {
  protected readonly session: ConsumerSession;

  constructor(options: DelegationConsumerOptions) {
    this.session = new ConsumerSession(options);
  }

  async claim(input: DelegationRunSelectionInput): Promise<ClaimedDelegationRun> {
    const selected = await this.session.selectStatic(input);
    const acquiredLease = !this.session.hasOwnedLease(selected) && await this.session.ensureRecoveryLease(selected);
    try {
      const current = await this.session.readSelectedStatus(selected, true);
      assertClaimable(current.existingStatus);
      // Refresh an existing lease before mutation, but not for a duplicate
      // claim: rejection must leave every lifecycle artifact byte-identical.
      if (!acquiredLease) await this.session.refreshOwnedLease(current);

      const timestamp = this.session.now().toISOString();
      const store = new DelegationRunStore(current.root);
      const status = await store.writeStatus(buildClaimedStatus(current, timestamp));
      await store.appendEvent({
        repo_id: current.repoId,
        run_id: current.runId,
        event_type: "claimed",
        timestamp
      });
      serviceEvent("runner_claimed", { repo_id: current.repoId, run_id: current.runId, runner: status.runner });
      return {
        repoId: current.repoId,
        runId: current.runId,
        root: current.root,
        run: current.run,
        status
      };
    } catch (error) {
      if (acquiredLease) await this.session.releaseLeaseQuietly(selected);
      throw error;
    }
  }

  async submitClaimed(input: DelegationRunSelectionInput): Promise<DelegationSubmissionResult> {
    if (!this.session.hasOwnedLease(input)) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }

    const selected = await this.session.selectStatic(input);
    await this.session.ensureRecoveryLease(selected);
    const current = await this.session.readSelectedStatus(selected, true);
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
    return await this.reconcileAndConsume(current, existingStatus);
  }

  /** Reconcile a claimed, running, or interaction-waiting run after a consumer restart. */
  async reconcileSubmission(input: DelegationRunSelectionInput): Promise<DelegationSubmissionResult> {
    const selected = await this.session.selectStatic(input);
    let acquiredLease;
    try {
      acquiredLease = await this.session.ensureRecoveryLease(selected);
    } catch (error) {
      // A foreign lease permits only a read to classify terminal runs.
      if (isRunnerLockActive(error)) {
        const observed = await this.session.readSelectedStatus(selected, true).catch(ignoreArtifactReadError);
        if (observed?.existingStatus && TERMINAL_RUNNER_STATUSES.has(observed.existingStatus.status)) {
          throw policyBlocked("terminal_status", "Delegation run is not eligible for submission reconciliation.");
        }
      }
      throw error;
    }
    try {
      const current = await this.session.readSelectedStatus(selected, true);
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
      return await this.reconcileAndConsume(current, existingStatus);
    } catch (error) {
      if (acquiredLease) await this.session.releaseLeaseQuietly(selected);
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
    status: AgentRunnerStatus
  ): Promise<DelegationSubmissionResult> {
    try {
      // The pending-answer probe calls the control plane too. Keep it inside
      // the same recovery window, with stop intents still taking precedence.
      const pendingAnswer = status.status === "awaiting_input"
        && await loadStopIntent(this.session, selected.repoId, selected.runId) === undefined
        && await this.session.remainingRuntimeMs(selected, status) !== 0
        && await hasPendingAnswerRecovery(this.session, selected);
      let submitted;
      if (!pendingAnswer) {
        submitted = await reconcileOwnedSubmission(this.session, selected, status);
        if ("submissionStopReason" in submitted) return submitted;
      }
      const observed = await consumePendingReply(this.session, selected, submitted);
      // A status read alone cannot establish recovery if the subsequent
      // interaction lookup or answer delivery is still failing.
      await settleRecoveryEpisode(this.session, selected, observed.operation.status);
      return observed;
    } catch (error) {
      await recordRecoveryFailure(this.session, { ...selected, startedAt: status.started_at ?? undefined }, error);
      throw error;
    }
  }

  /**
   * The single terminal writer of a bounded recovery episode that expired
   * without authoritative evidence (Stage 7D). The run's current status is
   * spread forward at `revision + 1` with its terminal timestamp, and exactly
   * one `unknown` event carries the bounded code. Freeze the charge without
   * changing the attempt's disposition, its expired recovery episode or the
   * upstream operation binding.
   *
   * Only a stored, expired episode, a durable control-plane identity, and a
   * non-terminal run reach this write, and it happens under a lease this
   * consumer owns. The identity is the whole requirement: a run whose first
   * contact failed has it and never earned an operation binding, and the same
   * expired window ends that run too - the outage outlived the documented
   * bound and there is no operation whose evidence could be missing. Anything
   * else - no episode, an unreadable deadline, no control-plane identity at
   * all, or an already terminal run - returns `undefined`. A foreign lease
   * refuses the selection before any recovery decision is made.
   */
  async finalizeExhaustedRecovery(input: DelegationRunSelectionInput): Promise<AgentRunnerStatus | undefined> {
    // The discovery pass can race a recovery by the previous owner. Recheck
    // mutable evidence inside the same lease as the terminal write.
    const owned = await this.selectOwnedForSingleRun(input);
    let status = owned.existingStatus;
    if (status === undefined || TERMINAL_RUNNER_STATUSES.has(status.status)) return undefined;
    const attempt = await this.session.attemptsFor(owned.root).readStart(owned.repoId, owned.runId, runnerFor(owned.run));
    if (attempt === undefined || attempt.recovery_attempts === 0) return undefined;
    if (!isRecoveryExpired(attempt, this.session.now())) return undefined;
    const state = await new ControlPlaneStateStore(owned.root).read(owned.repoId, owned.runId);
    // The durable identity is what the episode was recorded under. A null
    // `operation_id` is exactly the first-contact outage, whose binding was
    // never written: it is retained as it stands, like every other field.
    if (state === undefined) return undefined;
    assertSubmissionMode(owned, state);
    if (state.projection) status = await recoverProjectedPause(this.session, owned, status, state.projection);
    await this.session.refreshOwnedLease(owned);
    await this.session.accrueRuntimeCharge(owned, status);

    return await applyLifecycleStatus(
      this.session,
      {
        repoId: owned.repoId,
        runId: owned.runId,
        root: owned.root,
        run: owned.run,
        status,
        summary: RUNNER_RECOVERY_EXHAUSTED
      },
      "unknown"
    );
  }

  /**
   * Acquire the run lease before reading mutable status for the explicit
   * single-run entrypoint. The returned status is authoritative for this
   * ownership interval and may safely drive the next action.
   */
  async selectOwnedForSingleRun(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    return this.session.selectOwnedForSingleRun(input);
  }

  /** Refresh the lease owned by this consumer for a selected run. */
  async refreshOwned(input: DelegationRunSelectionInput): Promise<void> {
    const selected = await this.session.selectStatic(input);
    await this.session.refreshOwnedLease(selected);
  }

  /** Acquire the existing Stage 4A lease for a single-run state decision. */
  async acquireLease(input: DelegationRunSelectionInput): Promise<void> {
    const selected = await this.session.selectStatic(input);
    await this.session.ensureRecoveryLease(selected);
  }

  /** Release only the lease owned by this consumer for the selected run. */
  async releaseOwned(input: DelegationRunSelectionInput): Promise<void> {
    return this.session.releaseOwned(input);
  }

  async close(): Promise<void> {
    return this.session.close();
  }

  async pollSubmitted(
    input: DelegationRunSelectionInput,
    options: DelegationPollOptions = {}
  ): Promise<PolledDelegationRun> {
    return pollSubmitted(this.session, input, options);
  }
}

function assertClaimable(status: AgentRunnerStatus | undefined): void {
  if (status === undefined || status.status === "pending") return;
  if (TERMINAL_RUNNER_STATUSES.has(status.status)) {
    throw policyBlocked(
      "terminal_status",
      "Delegation run cannot be claimed because its existing runner status is terminal."
    );
  }
  throw lockActive("existing_active_state", "Delegation run already has an active runner state.");
}

function buildClaimedStatus(selected: EligibleDelegationRun, timestamp: string) {
  const existingStatus = selected.existingStatus;
  const baseStatus = {
    result_found: false,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    warnings: existingStatus?.warnings ?? []
  };

  return {
    ...baseStatus,
    schema_version: 2 as const,
    manifest_version: 3 as const,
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
