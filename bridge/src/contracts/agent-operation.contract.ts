import { z } from "zod";
import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";
import {
  ControlPlaneControlsSchema, ControlPlaneObservationSchema, ControlPlaneOperationStatusValueSchema
} from "../runner/control-plane-contracts.js";
import { AgentRunOperationIdSchema } from "./agent-runs.contract.js";
import { RepoInputSchema } from "./repo.contract.js";

export const AgentOperationInputSchema = RepoInputSchema.extend({
  run_id: AgentRunnerRunIdSchema,
  operation_id: AgentRunOperationIdSchema.describe("Main operation_id from repo_agent_runs or operationId from a steer of that run.")
}).strict();

export const AgentOperationResultSchema = z.object({
  ok: z.literal(true),
  repo_id: RepoInputSchema.shape.repo_id,
  run_id: AgentRunnerRunIdSchema,
  operation_id: AgentRunOperationIdSchema.describe("Bound main operation, even when filtering by steer ID."),
  status: ControlPlaneOperationStatusValueSchema.describe("Target status. Only reconciliationState.trustedTerminal confirms a terminal."),
  reconciliationState: ControlPlaneObservationSchema.shape.reconciliationState,
  interruptState: ControlPlaneObservationSchema.shape.interruptState,
  runtimePolicy: ControlPlaneObservationSchema.shape.runtimePolicy,
  controls: ControlPlaneControlsSchema.describe("Bound receipts. An ACK is not proof of interruption or compliance with an instruction.")
}).strict();

export type AgentOperationInput = z.infer<typeof AgentOperationInputSchema>;
export type AgentOperationResult = z.infer<typeof AgentOperationResultSchema>;
