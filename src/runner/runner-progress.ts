import type { AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import type { DelegationRunRecord } from "../delegation/run-store.js";
import type { DelegationConsumer } from "./delegation-consumer.js";
import type { DiscoveredRunKind } from "./runner-discovery.js";
import { persistFinalizationDecision } from "./git-evidence-finalizer.js";
import { ResultFinalizer } from "./result-finalizer.js";

/** The single logical operation a daemon currently admits, with its slot state. */
export type AdmittedRun = {
  repoId: string;
  runId: string;
  kind: DiscoveredRunKind;
  parked: boolean;
};

/**
 * Bounded result of one progression attempt. Only `terminal` and `parked` are
 * lifecycle states; `incomplete` and `stopped` mean the run keeps its existing
 * durable state and stays eligible for the next bounded attempt.
 */
export type RunProgressOutcome =
  | { kind: "terminal"; status: AgentRunnerStatus["status"] }
  | { kind: "parked"; status: "awaiting_input" }
  | { kind: "incomplete"; reason: "poll_not_recommended" | "runtime_budget_exhausted" }
  | { kind: "stopped" };

export type RunProgressOptions = {
  signal: AbortSignal;
  /** Lease-liveness seam; runs before every upstream poll wait. */
  onIdle: () => Promise<void>;
};

/** Mirrors the single-run entrypoint's terminal vocabulary. */
const TERMINAL_STATUSES: Partial<Record<AgentRunnerStatus["status"], true>> = {
  completed: true,
  failed: true,
  blocked_policy: true,
  blocked_verification: true,
  timed_out: true,
  canceled: true,
  committed: true
};

/**
 * Drive one admitted run through exactly the accepted single-run phases: claim
 * or reconcile, observe, and finalize through the shared result finalizer.
 *
 * This never interrupts a Codex task, never submits replacement work, and never
 * writes a terminal status outside `persistFinalizationDecision`. A stop request
 * only bounds how far the current phase may advance before it returns.
 */
export async function progressAdmittedRun(
  consumer: DelegationConsumer,
  admitted: Pick<AdmittedRun, "repoId" | "runId">,
  options: RunProgressOptions
): Promise<RunProgressOutcome> {
  const input = { repoId: admitted.repoId, runId: admitted.runId };
  const selected = await consumer.selectOwnedForSingleRun(input);
  const existingStatus = selected.existingStatus;

  // Discovery excludes terminal work, so this is only a claim/submit race
  // guard; the terminal event repair stays owned by the single-run entrypoint.
  if (existingStatus !== undefined && TERMINAL_STATUSES[existingStatus.status] === true) {
    return { kind: "terminal", status: existingStatus.status };
  }
  if (options.signal.aborted) {
    return { kind: "stopped" };
  }

  const finalizeCompleted = async (root: string, run: DelegationRunRecord): Promise<RunProgressOutcome> => {
    const decision = await new ResultFinalizer(root).finalize(run);
    const finalized = await persistFinalizationDecision({ root, run, decision });
    return { kind: "terminal", status: finalized.status };
  };

  let submitted;
  if (existingStatus === undefined || existingStatus.status === "pending") {
    await consumer.claim(input);
    submitted = await consumer.submitClaimed(input);
  } else {
    submitted = await consumer.reconcileSubmission(input);
  }

  if (submitted.recoveryStopReason === "completed_observed") {
    return await finalizeCompleted(submitted.root, submitted.run);
  }
  if (submitted.recoveryStopReason === "failed" || submitted.recoveryStopReason === "canceled") {
    return { kind: "terminal", status: submitted.status.status };
  }
  // Interaction-wait state stays bounded: Stage 5 owns the answer round trip,
  // so a parked run is reported instead of polled or replaced here.
  if (submitted.status.status === "awaiting_input") {
    return { kind: "parked", status: "awaiting_input" };
  }

  await consumer.refreshOwned(input);
  const result = await consumer.pollSubmitted(input, { signal: options.signal, onIdle: options.onIdle });
  switch (result.stopReason) {
    case "completed_observed":
      return await finalizeCompleted(result.root, result.run);
    case "awaiting_input":
      return { kind: "parked", status: "awaiting_input" };
    case "failed":
    case "canceled":
      return { kind: "terminal", status: result.status.status };
    case "poll_not_recommended":
    case "runtime_budget_exhausted":
      return { kind: "incomplete", reason: result.stopReason };
    case "stop_requested":
      return { kind: "stopped" };
  }
}
