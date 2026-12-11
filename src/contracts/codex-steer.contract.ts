import { z } from "zod";
import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";
import { ControlPlaneOperationStatusValueSchema, PiSteerStateSchema } from "../runner/control-plane-contracts.js";
import { RepoInputSchema } from "./repo.contract.js";

export const CodexSteerInputSchema = RepoInputSchema.extend({
  run_id: AgentRunnerRunIdSchema,
  message: z.string().trim().min(1).max(20_000).describe("Instruction for the current Codex turn, within the original task scope.")
}).strict();

export const CodexSteerResultSchema = z.object({
  ok: z.literal(true),
  operationId: z.string(),
  status: ControlPlaneOperationStatusValueSchema,
  delivery: z.enum(["accepted", "delivered", "unconfirmed"]),
  steerState: PiSteerStateSchema.optional()
}).strict();

export type CodexSteerInput = z.infer<typeof CodexSteerInputSchema>;
export type CodexSteerReceipt = Omit<z.infer<typeof CodexSteerResultSchema>, "ok">;
