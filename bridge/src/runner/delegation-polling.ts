import { CANCEL_UNRESOLVED_WARNING } from "../delegation/cancel-intent-store.js";
import { sleepUntil } from "./runner-sleep.js";
import type { ConsumerSession } from "./delegation-session.js";
import type {
  DelegationRunSelectionInput,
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

/**
 * Wait for an upstream polling recommendation in bounded slices, re-running the
 * caller's idle hook between them. A recommendation longer than one slice can
 * therefore never suspend lease liveness, and a stop request ends the wait at
 * the next slice boundary. No upstream call is made here.
 */
async function waitForRecommendedPoll(
  milliseconds: number,
  signal: AbortSignal,
  onIdle: (() => Promise<void>) | undefined,
  cancelRequested: () => Promise<boolean>
): Promise<void> {
  const deadline = Date.now() + milliseconds;
  while (!signal.aborted) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return;
    await sleepUntil(Math.min(remainingMs, POLL_IDLE_SLICE_MS), signal);
    if (signal.aborted) return;
    await onIdle?.();
    if (Date.now() < deadline && await cancelRequested()) return;
  }
}

export async function pollSubmitted(
  consumer: ConsumerSession,
  input: DelegationRunSelectionInput,
  options: DelegationPollOptions = {}
): Promise<PolledDelegationRun> {
  const context = await consumer.resolveSubmittedObservation(input, "cache_status");
  const adapter = consumer.createAdapter(context);
  const signal = options.signal ?? new AbortController().signal;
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

      const mapped = await mapObservedOperation(
        consumer,
        {
          ...buildSubmittedObservation(context.selected, status, operation),
          ...(guidance ? { warnings: [guidance] } : {})
        },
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

      if (signal.aborted) {
        return finish("stop_requested");
      }
      const remainingMs = await consumer.remainingRuntimeMs(context.selected, status);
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
      if (!operation.pollRecommended) return finish("poll_not_recommended");
      // An interrupt changes what we're waiting for. Check for confirmation
      // promptly, but never resubmit an acknowledged request.
      const delayMs = Math.min(
        operation.recommendedPollAfterSeconds * 1_000,
        attemptedStopIntent && attemptedStopIntent.state !== "unresolved" ? POLL_IDLE_SLICE_MS : Infinity,
        remainingMs || Infinity
      );
      // The durable runtime checkpoint and lease liveness both run before the
      // wait: a long recommendation must neither lose the runtime it already
      // consumed nor starve the caller's heartbeat.
      await consumer.accrueRuntimeCharge(context.selected, status);
      await options.onIdle?.();
      if (signal.aborted) {
        return finish("stop_requested");
      }
      if (delayMs > 0) {
        await waitForRecommendedPoll(delayMs, signal, options.onIdle, async () =>
          (await loadStopIntent(consumer, input.repoId, input.runId))?.state === "requested"
        );
      }
      if (signal.aborted) {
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
