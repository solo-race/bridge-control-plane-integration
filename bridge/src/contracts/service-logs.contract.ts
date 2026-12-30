import { z } from "zod";
import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";

const Service = z.enum(["bridge", "runner", "worker"]);
const Boundary = z.iso.datetime({ offset: true }).max(40).refine(value => Number.isFinite(Date.parse(value)));
const Cursor = z.string().min(1).max(2048).regex(/^[a-zA-Z0-9_-]+$/);
const MAX_LINES = 100;

export const ServiceLogsInputSchema = z.object({
  service: Service.describe("Fixed local service. This opt-in diagnostic is host-wide, not repository scoped."),
  since: Boundary.optional().describe("Inclusive ISO 8601 start with zone. Omit to tail recent matching lines."),
  until: Boundary.optional().describe("Inclusive ISO 8601 end with zone. Both boundaries use millisecond precision."),
  run_id: AgentRunnerRunIdSchema.optional().describe("Match an exact Delegation run ID in the message."),
  operation_id: z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).optional()
    .describe("Match a complete Plane operation ID. If supplied with run_id, both must match."),
  limit: z.int().min(1).max(MAX_LINES).optional().describe("Maximum matching lines per page (default 50, max 100)."),
  cursor: Cursor.optional().describe("Pass next_cursor with the same service, IDs and time filters to continue or poll.")
}).strict().refine(input => !input.since || !input.until || Date.parse(input.since) <= Date.parse(input.until), {
  message: "since must not be later than until.", path: ["until"]
});

export const ServiceLogsResultSchema = z.object({
  ok: z.literal(true),
  service: Service,
  backend: z.enum(["journald", "windows"]),
  lines: z.array(z.object({
    timestamp: z.iso.datetime().nullable(),
    message: z.string().max(4096)
  }).strict()).max(MAX_LINES),
  returned_count: z.int().min(0).max(MAX_LINES),
  next_cursor: Cursor,
  truncated: z.boolean(),
  warnings: z.array(z.string())
}).strict();

export type ServiceLogsInput = z.infer<typeof ServiceLogsInputSchema>;
export type ServiceLogsResult = z.infer<typeof ServiceLogsResultSchema>;
