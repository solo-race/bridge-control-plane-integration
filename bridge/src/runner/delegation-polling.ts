import type { AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { CANCEL_UNRESOLVED_WARNING } from "../delegation/cancel-intent-store.js";
import {
  accrueAttemptRuntime,
  attemptRuntimeChargeMs,
  CHARGEABLE_RUNTIME_STATUSES
} from "../delegation/runtime-accounting.js";
import { sleepUntil } from "./runner-sleep.js";
import type { ConsumerSession } from "./delegation-session.js";
import type {
  DelegationRunSelectionInput,
  EligibleDelegationRun,
  DelegationPollStopReason,
  DelegationPollOptions,
  PolledDelegationRun
} from "./delegation-consumer-types.js";
import { buildSubmittedObservation, connectHealthyAdapter } from "./delegation-observation.js";
import { mapObservedOperation } from "./delegation-lifecycle.js";
import {
  guidanceWarning,
  recordRecoveryFailure,
  settleRecoveryEpisode,
  loadStopIntent,
  requestRuntimeStop,
  attemptStopIntent
} from "./delegation-recovery.js";

/**
 * Longest part of an upstream polling recommendation that may pass without
 * re-running the caller's idle hook. Slicing keeps a lease heartbeat, and the
 * detection of a takeover, independent of the recommended wait length.
 */
export const POLL_IDLE_SLICE_MS = 1_000;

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

export async function pollSubmitted(
  consumer: ConsumerSession,
  input: DelegationRunSelectionInput,
  options: DelegationPollOptions = {}
): Promise<PolledDelegationRun> {
  const context = await consumer.resolveSubmittedObservation(input);
  const adapter = consumer.createAdapter(context);
  let observations = 0;
  let status = context.status;
  /** Bounded code for observed guidance the runner records but never executes. */
  let guidance: string | undefined;
  // The intent is re-read before every wait, so a stop recorded while this
  // poll was already running is honored at the next safe point.
  const initialIntent = await loadStopIntent(consumer, context.selected.repoId, context.selected.runId);
  let stopWarnings = initialIntent?.state === "unresolved" ? [CANCEL_UNRESOLVED_WARNING] : undefined;

  try {
    await connectHealthyAdapter(adapter);
    while (true) {
      const operation = await consumer.readAndCacheOperation(adapter, context);
      guidance = guidanceWarning(operation.nextRecommendedAction) ?? guidance;
      observations += 1;
      await accrueRuntimeCharge(consumer, context.selected, status);

      const mapped = await mapObservedOperation(
        consumer,
        buildSubmittedObservation(context.selected, status, operation),
        adapter
      );
      // Mapping a waiting operation may itself require another upstream call.
      await settleRecoveryEpisode(consumer, context.selected, operation.status);
      const observed = mapped.observed;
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

      if (options.signal?.aborted) {
        return finish("stop_requested");
      }
      const remainingMs = await consumer.remainingRuntimeMs(context.selected, status);
      if (!operation.pollRecommended && remainingMs !== 0) {
        return finish("poll_not_recommended");
      }
      if (remainingMs === 0 && await loadStopIntent(consumer, context.selected.repoId, context.selected.runId) === undefined) {
        await requestRuntimeStop(consumer, context.selected, context.binding.operationId);
      }

      // The stop is delivered before the wait, never after it: a long upstream
      // recommendation must not postpone the bounded interrupt this intent is
      // allowed to send. An acknowledged or unresolved intent sends nothing.
      const attemptedStopIntent = await attemptStopIntent(consumer, context.selected, operation, adapter);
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
      await accrueRuntimeCharge(consumer, context.selected, status);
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
    }
  } catch (error) {
    await recordRecoveryFailure(
      consumer,
      { ...context.selected, startedAt: context.status.started_at ?? undefined },
      error
    );
    throw error;
  } finally {
    await adapter.close();
  }
}

/**
 * Checkpoint the runtime charged since the attempt's last anchor. Only
 * statuses whose wall-clock intervals are charged accrue. The cap is what is
 * left *before* the unpersisted interval, so charging that interval can never
 * exceed the budget and can never reopen budget it already consumed.
 */
async function accrueRuntimeCharge(
  consumer: ConsumerSession,
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus
): Promise<void> {
  if (CHARGEABLE_RUNTIME_STATUSES[status.status] !== true) return;
  const attemptStore = consumer.attemptsFor(selected.root);
  const attempt = await attemptStore.read(selected.repoId, selected.runId);
  if (attempt === undefined) return;

  const now = consumer.now();
  const budget = await consumer.runtimeReaderFor(selected.root).read(selected.run, status, []);
  const unchargedMs = attemptRuntimeChargeMs(attempt, now.getTime()) - attempt.runtime_active_ms;
  const remainingBeforeMs = budget.effective_max_runtime_ms === null
    ? null
    : Math.max(0, budget.effective_max_runtime_ms - (budget.active_runtime_ms - unchargedMs));
  await accrueAttemptRuntime(attemptStore, selected.repoId, selected.runId, {
    now,
    remainingMs: remainingBeforeMs
  });
}
