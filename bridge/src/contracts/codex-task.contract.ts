import { z } from "zod";
import { AgentRunnerRunIdSchema, AgentRunnerStatusSchema, RunnerExecutionSchema } from "../delegation/artifact-contracts.js";
import { RepoInputSchema, RepoRelativePathSchema } from "./repo.contract.js";
import { AgentRunEffectiveStatusSchema } from "./agent-runs.contract.js";

export const CodexReviewInputSchema = RepoInputSchema.extend({ run_id: AgentRunnerRunIdSchema }).strict();

export const RunDiffSchema = z.object({
  base: z.string().regex(/^[a-f0-9]{40}$/),
  truncated: z.boolean(),
  worktree: z.string().nullable(),
  index: z.string().nullable(),
  states: z.array(z.object({
    path: RepoRelativePathSchema.max(512),
    exists: z.boolean(),
    kind: z.enum(["file", "symlink", "missing", "other"]),
    content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    head_blob_sha256: z.string().regex(/^[a-f0-9]{40}$/).optional(),
    index_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    executable: z.boolean().optional()
  }).strict()).max(100)
}).strict();

export const CodexReviewResultSchema = CodexReviewInputSchema.extend({
  ok: z.literal(true),
  historical: z.boolean(),
  status: AgentRunEffectiveStatusSchema,
  completed_at: z.string().nullable(),
  execution: RunnerExecutionSchema.nullable(),
  head_before: z.string().nullable(),
  head_after: z.string().nullable(),
  changed_paths: z.array(RepoRelativePathSchema).max(100),
  git_diff: RunDiffSchema.nullable(),
  legacy_result: z.object({
    status: z.string().optional(),
    summary: z.string().optional(),
    tests: z.array(z.string()).optional(),
    commands_run: z.array(z.string()).optional(),
    changed_files: z.array(RepoRelativePathSchema).optional()
  }).strict().optional().describe("Historical report, not evidence of Plane completion."),
  validation: AgentRunnerStatusSchema.shape.validation,
  commit: AgentRunnerStatusSchema.shape.commit,
  warnings: z.array(z.string())
}).strict();

export type CodexReviewInput = z.infer<typeof CodexReviewInputSchema>;
export type CodexReviewResult = z.infer<typeof CodexReviewResultSchema>;
