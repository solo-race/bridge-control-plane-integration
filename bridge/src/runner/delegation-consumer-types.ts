import type { AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import type { DelegationRunRecord } from "../delegation/run-store.js";
import type { RootRegistry } from "../services/root-registry.js";
import type { ControlPlaneOperation } from "./control-plane-contracts.js";
import type { ValidatedPendingInteraction } from "./pending-interaction-observation.js";

export type DelegationRunSelectionInput = {
  repoId: string;
  runId: string;
};

type SelectedRun = DelegationRunSelectionInput & {
  root: string;
  run: DelegationRunRecord;
};

export type EligibleDelegationRun = SelectedRun & { existingStatus?: AgentRunnerStatus };

export type ClaimedDelegationRun = SelectedRun & { status: AgentRunnerStatus };

export type SubmittedDelegationRun = ClaimedDelegationRun & {
  operation: ControlPlaneOperation;
  recoveryStopReason?: Exclude<DelegationPollStopReason, "poll_not_recommended" | "runtime_budget_exhausted">;
  /**
   * Bounded diagnostic codes observed while progressing this run. Always
   * codes, never paths or operator text.
   */
  warnings?: string[];
};

/** Terminal submission outcome with no upstream operation to observe. */
export type DelegationSubmissionStop = ClaimedDelegationRun & {
  submissionStopReason: "stopped" | "terminal";
};

export type DelegationSubmissionResult = SubmittedDelegationRun | DelegationSubmissionStop;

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
