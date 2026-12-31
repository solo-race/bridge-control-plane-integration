import {
  CancelIntentStore,
  MAX_INTERRUPT_ATTEMPTS,
  type CancelIntentReason,
  type CancelIntentRecord
} from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { AgentRunFailureSchema, DelegationFailureStore } from "../delegation/failure-store.js";
import {
  advanceRecoveryEpisode,
  isRejectedGuidanceAction,
  observationEndsRecoveryEpisode,
  RUNNER_RECOVERY_GUIDANCE_REJECTED,
  transientRecoveryCode
} from "../delegation/recovery-policy.js";
import { isArtifactReadError, isControlPlaneError, type RepoReaderError } from "../runtime/errors.js";
import { isFileWriteError } from "../runtime/fs-helpers.js";
import type { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import { runnerFor } from "./delegation-binding.js";
import type { ControlPlaneOperation } from "./control-plane-contracts.js";
import type { ConsumerSession } from "./delegation-session.js";
import type { EligibleDelegationRun } from "./delegation-consumer-types.js";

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
export const STOP_INTENT_STATUS: Record<CancelIntentReason, "interrupted" | "timed_out"> = {
  cancel_requested: "interrupted",
  runtime_budget_exhausted: "timed_out"
};

/**
 * Bounded code for upstream guidance, or `undefined` when the action is one of
 * the passive observation actions the runner may pace itself by. Guidance is
 * never executed: an unrecognized or repair-shaped action is reported as a
 * bounded warning code and nothing else happens.
 */
export function guidanceWarning(action: string): string | undefined {
  return isRejectedGuidanceAction(action) ? RUNNER_RECOVERY_GUIDANCE_REJECTED : undefined;
}

/** Keep the latest failed exchange even if its recovery episode later clears. */
export async function recordLastFailure(
  consumer: ConsumerSession,
  target: RecoveryEpisodeTarget,
  diagnostics: RepoReaderError["diagnostics"],
  retryCount?: number
): Promise<void> {
  const fields = AgentRunFailureSchema.shape;
  const category = fields.category.safeParse(diagnostics.category).data ?? "unknown";
  const workerReason = fields.worker_reason.safeParse(diagnostics.worker_reason).data;
  const tool = fields.tool.safeParse(diagnostics.tool).data
    ?? (category === "pending_interaction" ? "codex_list_pending_interactions" : null);
  // A local checkpoint or reconciliation error isn't another failed tool.
  // Startup failures, on the other hand, occur before a tool can be called.
  if (!tool && ![
    "spawn", "permission_denied", "process_exit", "timeout", "not_connected", "mcp_protocol", "approved_root", "configuration", "sqlite_busy"
  ].includes(category)) return;
  const occurred_at = consumer.now().toISOString();
  await consumer.refreshOwnedLease(target);
  try {
    const provider = runnerFor(target.run);
    // The first failure starts an episode; only previous failures have
    // already caused retries. Interrupts have a separate bounded counter.
    const retry_count = retryCount
      ?? (await consumer.attemptsFor(target.root).readStart(target.repoId, target.runId, provider))?.recovery_attempts
      ?? 0;
    await new DelegationFailureStore(target.root).write({
      repo_id: target.repoId,
      run_id: target.runId,
      provider,
      last_failure: {
        tool, category, occurred_at, retry_count,
        ...(workerReason ? { worker_reason: workerReason } : {}),
        ...(category === "sqlite_busy" ? {
          lock_wait_ms: fields.lock_wait_ms.safeParse(diagnostics.lock_wait_ms).data,
          db_retry_count: fields.db_retry_count.safeParse(diagnostics.db_retry_count).data
        } : {}),
        upstream_code: fields.upstream_code.safeParse(diagnostics.upstream_code).data ?? null
      }
    });
  } catch (error) {
    // Diagnostics must not replace the original fault or change its retry policy.
    if (!isArtifactReadError(error) && !isFileWriteError(error)) throw error;
  }
}

/**
 * Record the failure and one bounded recovery attempt if it is transient.
 * The episode's deadline is set by its first failure and preserved by every
 * later one, so a restart can neither extend nor reset the window. A failure
 * that is not a transient shape does not touch the recovery checkpoint.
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
 * A bounded artifact error should not mask the upstream failure.
 */
export async function recordRecoveryFailure(
  consumer: ConsumerSession,
  target: RecoveryEpisodeTarget,
  error: unknown
): Promise<void> {
  if (!isControlPlaneError(error)) return;
  await recordLastFailure(consumer, target, error.diagnostics);
  const code = transientRecoveryCode({
    code: error.code,
    retryable: error.retryable,
    diagnostics: error.diagnostics
  });
  if (code === undefined) return;
  const store = consumer.attemptsFor(target.root);
  try {
    const attempt = await store.read(target.repoId, target.runId)
      ?? await store.beginStart(target.repoId, target.runId, target.startedAt, runnerFor(target.run));
    const now = consumer.now();
    await store.write({
      ...attempt,
      ...advanceRecoveryEpisode(attempt, { now, code })
    });
    // Distinguish an unavailable Plane from a worker that Plane observed
    // exiting. Only a subsequent successful observation clears this marker.
    const plane = new ControlPlaneStateStore(target.root);
    const state = await plane.read(target.repoId, target.runId);
    if (state) {
      await consumer.refreshOwnedLease(target);
      await plane.update(target.repoId, target.runId, {
        operation_id: state.operation_id,
        observation: { ...state.observation, communicationFailureAt: now.toISOString() }
      });
    }
  } catch (writeError) {
    // A bounded write failure is not evidence about the upstream, so it never
    // replaces the transient failure this pass reports.
    if (!isArtifactReadError(writeError) && !isFileWriteError(writeError)) throw writeError;
  }
}

/**
 * End the recovery episode after an upstream exchange that came back with a
 * live operation status. Every answer ends the episode except the app-server's
 * own death (`orphaned`, `unknown_after_app_server_exit`): that is the exact
 * condition an episode records, so its bounded window stays as evidence. A
 * run without an episode is left untouched, without a write.
 */
export async function settleRecoveryEpisode(
  consumer: ConsumerSession,
  target: RecoveryEpisodeTarget,
  status: ControlPlaneOperation["status"]
): Promise<void> {
  if (!observationEndsRecoveryEpisode(status)) return;
  const store = consumer.attemptsFor(target.root);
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
  } catch (error) {
    // The successful observation already happened; a bounded write failure
    // never turns it into a failure of this pass.
    if (!isArtifactReadError(error) && !isFileWriteError(error)) throw error;
  }
}

/**
 * The durable stop intent for one run, if any. It is re-read at every poll
 * boundary so a stop requested while the run was waiting is honored.
 */
export async function loadStopIntent(
  consumer: ConsumerSession,
  repoId: string,
  runId: string
): Promise<CancelIntentRecord | undefined> {
  return await new CancelIntentStore(consumer.registry.get(repoId).root, consumer.now).read(repoId, runId);
}

export async function requestRuntimeStop(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  operationId?: string
): Promise<CancelIntentRecord> {
  await consumer.refreshOwnedLease(selected);
  return await new CancelIntentStore(selected.root, consumer.now).requestCancel({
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
export async function attemptStopIntent(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  operation: ControlPlaneOperation,
  adapter: CodexControlPlaneAdapter
): Promise<CancelIntentRecord | undefined> {
  const store = new CancelIntentStore(selected.root, consumer.now);
  const intent = await store.read(selected.repoId, selected.runId);
  if (intent === undefined || intent.state !== "requested") return intent;
  await consumer.refreshOwnedLease(selected);
  // Pre-submit requests can have no operation yet. A bound intent cannot
  // follow a different operation after a recovery or artifact replacement.
  if (intent.operation_id !== null && intent.operation_id !== operation.operationId) {
    return store.markUnresolved(selected.repoId, selected.runId);
  }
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
  let acknowledgement;
  try {
    acknowledgement = await adapter.interrupt(operation.operationId, target);
    if (acknowledgement.status === "failed") {
      await recordLastFailure(consumer, selected, {
        category: "interrupt_failed", tool: "codex_interrupt_turn"
      }, attempted.interrupt_attempts - 1);
    }
  } catch (error) {
    // A rejected, unsupported, or unanswered interrupt says nothing about the
    // upstream turn: the run stays observed either way.
    if (!isControlPlaneError(error)) throw error;
    await recordLastFailure(consumer, selected, error.diagnostics, attempted.interrupt_attempts - 1);
  }
  if (acknowledgement && acknowledgement.status !== "failed") {
    return store.markAcknowledged(selected.repoId, selected.runId, {
      commandId: acknowledgement.commandId
    });
  }
  return attempted.interrupt_attempts >= maxAttempts
    ? await store.markUnresolved(selected.repoId, selected.runId)
    : attempted;
}
