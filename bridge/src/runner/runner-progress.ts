import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { CANCEL_UNRESOLVED_WARNING } from "../delegation/cancel-intent-store.js";
import { RUNNER_RECOVERY_GUIDANCE_REJECTED } from "../delegation/recovery-policy.js";
import type { DelegationConsumer } from "./delegation-consumer.js";
import type {
  DelegationPollOptions,
  DelegationSubmissionStop,
  EligibleDelegationRun,
  PolledDelegationRun
} from "./delegation-consumer-types.js";
import type { DiscoveredRunKind } from "./runner-discovery.js";
import { finalizeCompleted } from "./git-evidence-finalizer.js";

/**
 * Bounded codes a progressed run hands to the daemon's warning channel. A code
 * outside this set describes an artifact or a policy decision that is already
 * recorded where it happened, so it is not republished from a pass outcome.
 */
const PASS_THROUGH_WARNINGS = new Set<string>([CANCEL_UNRESOLVED_WARNING, RUNNER_RECOVERY_GUIDANCE_REJECTED]);

/**
 * Progress an owned, nonterminal run. The caller handles existing terminal
 * evidence: only an explicit single-run invocation may repair missing events.
 */
export async function driveOwnedRun(
  consumer: DelegationConsumer,
  selected: EligibleDelegationRun,
  options?: DelegationPollOptions
): Promise<DelegationSubmissionStop | PolledDelegationRun> {
  const input = { repoId: selected.repoId, runId: selected.runId };
  let submitted;
  if (selected.existingStatus === undefined || selected.existingStatus.status === "pending") {
    await consumer.claim(input);
    submitted = await consumer.submitClaimed(input);
  } else {
    submitted = await consumer.reconcileSubmission(input);
  }
  if ("submissionStopReason" in submitted) return submitted;

  // An observation made during recovery counts once. A parked run must
  // wait for an answer, not enter another poll or submit replacement work.
  const stopReason = submitted.recoveryStopReason
    ?? (submitted.status.status === "awaiting_input" ? "awaiting_input" : undefined);
  let result: PolledDelegationRun;
  if (stopReason !== undefined) {
    result = { ...submitted, stopReason, observations: 1 };
  } else {
    await consumer.refreshOwned(input);
    result = await consumer.pollSubmitted(input, options);
    if (submitted.warnings?.length) {
      result = { ...result, warnings: [...submitted.warnings, ...(result.warnings ?? [])] };
    }
  }
  return result.stopReason === "completed_observed"
    ? { ...result, status: await finalizeCompleted(result) }
    : result;
}

/** One logical operation admitted by the daemon, with its slot state. */
export type AdmittedRun = {
  repoId: string;
  runId: string;
  /** Canonical repository root the run's artifacts live under. */
  root: string;
  kind: DiscoveredRunKind;
  parked: boolean;
};

/**
 * Bounded result of one progression attempt. Only `terminal` and `parked` are
 * lifecycle states; `incomplete` and `stopped` mean the run keeps its existing
 * durable state and stays eligible for the next bounded attempt.
 *
 * `warnings` carries the bounded diagnostic codes observed while progressing
 * the run, for example a recorded stop intent whose interrupt attempts were
 * spent without an acknowledgement, or upstream guidance the runner records but
 * never executes. It stays optional so an outcome without any keeps its
 * historical shape, and every entry is a code: never a path or free text.
 */
export type RunProgressOutcome = (
  | { kind: "terminal"; status: AgentRunnerStatus["status"] }
  | { kind: "parked"; status: "awaiting_input" }
  | { kind: "incomplete"; reason: "poll_not_recommended" | "runtime_budget_exhausted" }
  | { kind: "stopped" }
) & { warnings?: string[] };

type RunProgressOptions = {
  signal: AbortSignal;
  /** Lease-liveness seam; runs before every upstream poll wait. */
  onIdle: () => Promise<void>;
};

/**
 * Drive one admitted run through exactly the accepted single-run phases: claim
 * or reconcile, observe, and finalize through the shared result finalizer.
 *
 * A daemon stop signal only bounds this progression pass; it does not
 * interrupt the turn or submit replacement work. A durable stop intent
 * (manual cancellation or an expired explicit runtime budget) is different:
 * the consumer delivers it upstream and waits for terminal evidence.
 *
 * A terminal status has exactly four writers: the finalization decision for a
 * completed run, the observed-lifecycle mapping for a terminal upstream status,
 * the local terminal write when submission was rejected or a stop intent
 * prevented submission, and the bounded recovery-exhaustion write, which belongs to the
 * daemon's recovery gate and never runs while a transient failure is still
 * inside its window. Every one of them writes once, and a terminal status is
 * never reopened.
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
  if (existingStatus !== undefined && TERMINAL_RUNNER_STATUSES.has(existingStatus.status)) {
    return { kind: "terminal", status: existingStatus.status };
  }
  if (options.signal.aborted) {
    return { kind: "stopped" };
  }

  const result = await driveOwnedRun(consumer, selected, options);
  if ("submissionStopReason" in result) {
    return { kind: "terminal", status: result.status.status };
  }
  const warnings = [...new Set(result.warnings)].filter((code) => PASS_THROUGH_WARNINGS.has(code));
  const outcome = (value: RunProgressOutcome): RunProgressOutcome =>
    warnings.length === 0 ? value : { ...value, warnings };
  switch (result.stopReason) {
    case "awaiting_input":
      return outcome({ kind: "parked", status: "awaiting_input" });
    case "completed_observed":
    case "failed":
    case "canceled":
      return outcome({ kind: "terminal", status: result.status.status });
    case "poll_not_recommended":
    case "runtime_budget_exhausted":
      return outcome({ kind: "incomplete", reason: result.stopReason });
    case "stop_requested":
      return outcome({ kind: "stopped" });
  }
}
