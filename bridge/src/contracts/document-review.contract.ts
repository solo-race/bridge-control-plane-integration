import { z } from "zod";
import { PathInputSchema } from "./file.contract.js";
import { RepoInputSchema } from "./repo.contract.js";

export const DocumentReviewInputSchema = RepoInputSchema.extend({
  ...PathInputSchema.shape,
  override_default_excludes: z.boolean().optional(),
  start: z.number().int().min(1).max(1_048_576).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  sheet: z.number().int().min(1).max(1024).optional()
}).strict();

export const DocumentReviewResultSchema = z.object({
  path: z.string(),
  format: z.enum(["pdf", "docx", "xlsx"]),
  unit: z.enum(["page", "paragraph", "row"]),
  sheet: z.object({ index: z.number().int(), name: z.string() }).optional(),
  sheet_count: z.number().int().optional(),
  items: z.array(z.object({ index: z.number().int(), text: z.string(), truncated: z.boolean() })),
  next_start: z.number().int().nullable(),
  warnings: z.array(z.string())
});

export type DocumentReviewInput = z.infer<typeof DocumentReviewInputSchema>;
export type DocumentReviewResult = z.infer<typeof DocumentReviewResultSchema>;
