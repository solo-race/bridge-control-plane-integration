import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, type DelegationRunRecord } from "../delegation/run-store.js";
import { RootRegistry } from "../services/root-registry.js";
import { publicAgentRunObservation } from "../services/agent-run-observation.js";
import { DelegationConsumer } from "./delegation-consumer.js";
import type { DelegationPollStopReason } from "./delegation-consumer-types.js";
import { controlPlaneObservation, type ControlPlaneOperation } from "./control-plane-contracts.js";
import { driveOwnedRun } from "./runner-progress.js";

type SingleRunOptions = {
  configPath: string;
  repoId: string;
  runId: string;
  executablePath: string;
  callTimeoutMs?: number;
};

type SingleRunResult = {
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

    if (existingStatus !== undefined && TERMINAL_RUNNER_STATUSES.has(existingStatus.status)) {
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

    const result = await driveOwnedRun(consumer, selected);
    if ("submissionStopReason" in result) {
      return {
        ...input,
        status: result.status.status,
        stopReason: result.submissionStopReason,
        observations: 0,
        upstreamStatus: null
      };
    }
    return {
      ...input,
      status: result.status.status,
      stopReason: result.stopReason,
      observations: result.observations,
      ...operationSummary(result.operation)
    };
  } finally {
    await consumer.close();
  }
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
  switch (status.status) {
    case "completed":
    case "failed":
    case "interrupted":
    case "unknown":
    case "timed_out":
      await new DelegationRunStore(root).appendEventIfAbsent({
        repo_id: run.repo_id,
        run_id: run.run_id,
        event_type: status.status,
        timestamp: status.completed_at ?? status.updated_at,
        summary: "Recovered terminal lifecycle evidence."
      });
  }
}
