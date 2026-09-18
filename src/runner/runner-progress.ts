import type { AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { CANCEL_UNRESOLVED_WARNING } from "../delegation/cancel-intent-store.js";
import { RUNNER_RECOVERY_GUIDANCE_REJECTED } from "../delegation/recovery-policy.js";
import type { DelegationRunRecord } from "../delegation/run-store.js";
import type { DelegationConsumer } from "./delegation-consumer.js";
import type { DiscoveredRunKind } from "./runner-discovery.js";
import { persistFinalizationDecision } from "./git-evidence-finalizer.js";
import { ResultFinalizer } from "./result-finalizer.js";

/**
 * Bounded codes a progressed run hands to the daemon's warning channel. A code
 * outside this set describes an artifact or a policy decision that is already
 * recorded where it happened, so it is not republished from a pass outcome.
 */
const PASS_THROUGH_WARNINGS: Readonly<Partial<Record<string, true>>> = {
  [CANCEL_UNRESOLVED_WARNING]: true,
  [RUNNER_RECOVERY_GUIDANCE_REJECTED]: true
};

/** Every bounded pass-outcome code of one observation, deduplicated in order. */
function passThroughWarnings(warnings: string[] | undefined): string[] {
  if (warnings === undefined) return [];
  const seen: Partial<Record<string, true>> = {};
  const codes: string[] = [];
  for (const code of warnings) {
    if (PASS_THROUGH_WARNINGS[code] !== true || seen[code] === true) continue;
    seen[code] = true;
    codes.push(code);
  }
  return codes;
}

/** Two deduplicated code lists merged in order, without duplicates. */
function mergeWarnings(first: string[], second: string[]): string[] {
  const seen: Partial<Record<string, true>> = {};
  const merged: string[] = [];
  for (const code of [...first, ...second]) {
    if (seen[code] === true) continue;
    seen[code] = true;
    merged.push(code);
  }
  return merged;
}

/** The single logical operation a daemon currently admits, with its slot state. */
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
 * On its own initiative this never interrupts a Codex task and never submits
 * replacement work: a stop request only bounds how far the current phase may
 * advance before it returns. A recorded stop intent is different, because the
 * run's own operator asked for it: the consumer delivers it upstream through
 * `codex_interrupt_turn` and records the terminal the recorded reason claims
 * once upstream reports the turn ended.
 *
 * A terminal status has exactly four writers: the finalization decision for a
 * completed run, the observed-lifecycle mapping for a terminal upstream status,
 * the local stop write for a recorded intent whose run provably never reached
 * upstream, and the bounded recovery-exhaustion write, which belongs to the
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
  let passedWarnings: string[] = [];
  const outcome = (value: RunProgressOutcome): RunProgressOutcome =>
    passedWarnings.length === 0 ? value : { ...value, warnings: passedWarnings };

  // The only pre-submit outcome is a recorded stop intent whose run provably
  // never reached upstream: it was closed locally, so it is terminal and no
  // operation exists to observe for it.
  if ("submissionStopReason" in submitted) {
    return { kind: "terminal", status: submitted.status.status };
  }
  passedWarnings = passThroughWarnings(submitted.warnings);

  if (submitted.recoveryStopReason === "completed_observed") {
    return outcome(await finalizeCompleted(submitted.root, submitted.run));
  }
  if (submitted.recoveryStopReason === "failed" || submitted.recoveryStopReason === "canceled") {
    return outcome({ kind: "terminal", status: submitted.status.status });
  }
  // Interaction-wait state stays bounded: Stage 5 owns the answer round trip,
  // so a parked run is reported instead of polled or replaced here.
  if (submitted.status.status === "awaiting_input") {
    return outcome({ kind: "parked", status: "awaiting_input" });
  }

  await consumer.refreshOwned(input);
  const result = await consumer.pollSubmitted(input, { signal: options.signal, onIdle: options.onIdle });
  passedWarnings = mergeWarnings(passedWarnings, passThroughWarnings(result.warnings));
  switch (result.stopReason) {
    case "completed_observed":
      return outcome(await finalizeCompleted(result.root, result.run));
    case "awaiting_input":
      return outcome({ kind: "parked", status: "awaiting_input" });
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
