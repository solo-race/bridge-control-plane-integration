import type { AgentRunnerStatus, AgentRunnerEventType } from "../delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, type DelegationRunRecord } from "../delegation/run-store.js";
import { RootRegistry } from "../services/root-registry.js";
import { publicAgentRunObservation } from "../services/agent-run-observation.js";
import { DelegationConsumer } from "./delegation-consumer.js";
import type { DelegationPollStopReason, DelegationSubmissionResult } from "./delegation-consumer-types.js";
import { controlPlaneObservation, type ControlPlaneOperation } from "./control-plane-contracts.js";
import { persistFinalizationDecision } from "./git-evidence-finalizer.js";
import { ResultFinalizer } from "./result-finalizer.js";
import { RepoReaderError } from "../runtime/errors.js";

export type SingleRunOptions = {
  configPath: string;
  repoId: string;
  runId: string;
  executablePath: string;
  callTimeoutMs?: number;
};

export type SingleRunResult = {
  repoId: string;
  runId: string;
  status: AgentRunnerStatus["status"];
  /**
   * `stopped` is the pre-submit outcome of a recorded stop intent: the run was
   * closed locally, so `status` carries the terminal it recorded.
   */
  stopReason: DelegationPollStopReason | "terminal" | "stopped";
  observations: number;
  upstreamStatus: ControlPlaneOperation["status"] | null;
  controlPlane?: ReturnType<typeof publicAgentRunObservation>;
};

function operationSummary(operation: ControlPlaneOperation) {
  return {
    upstreamStatus: operation.status,
    controlPlane: publicAgentRunObservation(operation.status, controlPlaneObservation(operation), new Date())
  };
}

export async function runSingleDelegation(options: SingleRunOptions, registry?: RootRegistry): Promise<SingleRunResult> {
  const consumer = new DelegationConsumer({
    registry: registry ?? await RootRegistry.fromFile(options.configPath),
    controlPlane: {
      executablePath: options.executablePath,
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs })
    }
  });
  const input = { repoId: options.repoId, runId: options.runId };

  try {
    const selected = await consumer.selectOwnedForSingleRun(input);
    const existingStatus = selected.existingStatus;

    if (existingStatus !== undefined && isTerminalStatus(existingStatus.status)) {
      // Event repair is a durable mutation, so retain the same lease boundary
      // as every other single-run write even though terminal status itself is
      // never reopened.
      const binding = await new ControlPlaneStateStore(selected.root).read(selected.repoId, selected.runId);
      await repairTerminalEvents(selected.root, selected.run, existingStatus);
      return {
        repoId: selected.repoId,
        runId: selected.runId,
        status: existingStatus.status,
        stopReason: "terminal",
        observations: 0,
        upstreamStatus: binding?.last_external_status ?? null,
        ...(binding && (binding.last_external_status !== null || binding.observation) ? {
          controlPlane: publicAgentRunObservation(binding.last_external_status, binding.observation ?? {}, new Date())
        } : {})
      };
    }

    let submitted: DelegationSubmissionResult;
    if (existingStatus === undefined || existingStatus.status === "pending") {
      await consumer.claim(input);
      submitted = await consumer.submitClaimed(input);
    } else {
      submitted = await consumer.reconcileSubmission(input);
    }

    // Rejected or locally stopped submissions have no operation to observe.
    if ("submissionStopReason" in submitted) {
      return {
        repoId: submitted.repoId,
        runId: submitted.runId,
        status: submitted.status.status,
        stopReason: submitted.submissionStopReason,
        observations: 0,
        upstreamStatus: null
      };
    }

    if (submitted.recoveryStopReason === "completed_observed") {
      const decision = await new ResultFinalizer(submitted.root).finalize(submitted.run);
      const finalizedStatus = await persistFinalizationDecision({
        root: submitted.root,
        run: submitted.run,
        decision
      });
      return {
        repoId: submitted.repoId,
        runId: submitted.runId,
        status: finalizedStatus.status,
        stopReason: "completed_observed",
        observations: 1,
        ...operationSummary(submitted.operation)
      };
    }
    if (submitted.recoveryStopReason === "failed" || submitted.recoveryStopReason === "canceled") {
      return {
        repoId: submitted.repoId,
        runId: submitted.runId,
        status: submitted.status.status,
        stopReason: submitted.recoveryStopReason,
        observations: 1,
        ...operationSummary(submitted.operation)
      };
    }

    // Interaction-wait state is deliberately bounded here. Stage 5 owns the
    // answer/approval round trip, so do not poll or submit replacement work.
    if (submitted.status.status === "awaiting_input") {
      return {
        repoId: submitted.repoId,
        runId: submitted.runId,
        status: submitted.status.status,
        stopReason: "awaiting_input",
        observations: 1,
        ...operationSummary(submitted.operation)
      };
    }

    await consumer.refreshOwned(input);
    const result = await consumer.pollSubmitted(input);
    let status = result.status.status;

    if (result.stopReason === "completed_observed") {
      const decision = await new ResultFinalizer(result.root).finalize(result.run);
      const finalizedStatus = await persistFinalizationDecision({
        root: result.root,
        run: result.run,
        decision
      });
      status = finalizedStatus.status;
    }

    return {
      repoId: result.repoId,
      runId: result.runId,
      status,
      stopReason: result.stopReason,
      observations: result.observations,
      ...operationSummary(result.operation)
    };
  } finally {
    await consumer.close();
  }
}

const TERMINAL_STATUSES = new Set<AgentRunnerStatus["status"]>([
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
]);

function isTerminalStatus(status: AgentRunnerStatus["status"]): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Repair only bounded terminal lifecycle evidence that may have been lost
 * after the authoritative status write. No terminal status is recomputed or
 * rewritten, and upstream completion evidence is never invented here.
 */
async function repairTerminalEvents(
  root: string,
  run: DelegationRunRecord,
  status: AgentRunnerStatus
): Promise<void> {
  const eventTypes: AgentRunnerEventType[] = [];
  if (status.result_found && (status.status === "completed"
    || status.status === "failed"
    || status.status === "blocked_verification")) {
    eventTypes.push("result_detected");
  }
  switch (status.status) {
    case "completed":
    case "failed":
    case "canceled":
    case "timed_out":
      eventTypes.push(status.status);
      break;
    default:
      break;
  }
  if (eventTypes.length === 0) return;

  const store = new DelegationRunStore(root);
  const events = await store.readEvents(run.run_id, run.repo_id);
  for (const eventType of eventTypes) {
    const matching = events.filter((event) => event.event_type === eventType);
    if (matching.length > 1) {
      throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Duplicate terminal lifecycle evidence.", {
        diagnostics: { event_type: eventType }
      });
    }
    if (matching.length === 0) {
      await store.appendEvent({
        repo_id: run.repo_id,
        run_id: run.run_id,
        event_type: eventType,
        timestamp: status.completed_at ?? status.updated_at,
        summary: "Recovered terminal lifecycle evidence."
      });
    }
  }
}
