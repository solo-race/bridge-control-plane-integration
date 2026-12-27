import { z } from "zod";
import { AgentRunnerRunIdSchema, AgentRunnerStatusSchema } from "../delegation/artifact-contracts.js";
import { CancelIntentReasonSchema, CancelIntentStateSchema } from "../delegation/cancel-intent-store.js";
import { RepoInputSchema } from "./repo.contract.js";

export const CodexCancelInputSchema = RepoInputSchema.extend({
  run_id: AgentRunnerRunIdSchema
}).strict();

export const CodexCancelResultSchema = CodexCancelInputSchema.extend({
  ok: z.literal(true),
  status: AgentRunnerStatusSchema.shape.status.nullable().describe("Last recorded lifecycle status, not a live observation."),
  cancel_state: z.enum([...CancelIntentStateSchema.options, "already_terminal", "not_submitted"])
    .describe("An intent or interrupt acknowledgement is not proof that the turn stopped."),
  lease: z.enum(["none", "live", "stale"]),
  reason: CancelIntentReasonSchema.optional(),
  requested_at: z.string().datetime().optional()
}).strict();

export type CodexCancelInput = z.infer<typeof CodexCancelInputSchema>;
export type CodexCancelReceipt = Omit<z.infer<typeof CodexCancelResultSchema>, "ok">;
