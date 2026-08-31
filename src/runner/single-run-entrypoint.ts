import type { AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { RootRegistry } from "../services/root-registry.js";
import {
  DelegationConsumer,
  type DelegationPollStopReason
} from "./delegation-consumer.js";
import type { ControlPlaneOperation } from "./control-plane-contracts.js";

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
  stopReason: DelegationPollStopReason;
  observations: number;
  upstreamStatus: ControlPlaneOperation["status"];
};

export async function runSingleDelegation(options: SingleRunOptions): Promise<SingleRunResult> {
  const registry = await RootRegistry.fromFile(options.configPath);
  const consumer = new DelegationConsumer({
    registry,
    controlPlane: {
      executablePath: options.executablePath,
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs })
    }
  });
  const input = { repoId: options.repoId, runId: options.runId };

  await consumer.claim(input);
  await consumer.submitClaimed(input);
  const result = await consumer.pollSubmitted(input);

  return {
    repoId: result.repoId,
    runId: result.runId,
    status: result.status.status,
    stopReason: result.stopReason,
    observations: result.observations,
    upstreamStatus: result.operation.status
  };
}
