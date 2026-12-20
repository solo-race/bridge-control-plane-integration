import { z } from "zod";
import { PathInputSchema } from "./file.contract.js";
import { RepoInputSchema } from "./repo.contract.js";

export const ImagePreviewInputSchema = RepoInputSchema.extend({
  ...PathInputSchema.shape,
  override_default_excludes: z.boolean().optional()
}).strict();

export const ImagePreviewResultSchema = z.object({
  path: z.string(),
  mime_type: z.enum(["image/png", "image/jpeg"]),
  size_bytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  warnings: z.array(z.string())
});

export type ImagePreviewInput = z.infer<typeof ImagePreviewInputSchema>;
