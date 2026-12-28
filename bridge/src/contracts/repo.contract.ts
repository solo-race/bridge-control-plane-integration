import { z } from "zod";
import { isRepoRelativeFilePath } from "../policies/repo-relative-file-path.js";

export const RepoRelativePathSchema = z.string().refine(isRepoRelativeFilePath, {
  message: "Expected a safe repo-relative POSIX path."
});

export const RepoInputSchema = z.object({
  repo_id: z.string().min(1).describe("Stable approved repository id from repo_list_roots.")
});
export type RepoInput = z.infer<typeof RepoInputSchema>;

export const RepoTreeInputSchema = RepoInputSchema.extend({
  path: z.string().optional(),
  max_depth: z.number().int().positive().optional(),
  page_size: z.number().int().positive().optional(),
  include_files: z.boolean().optional(),
  respect_default_excludes: z.boolean().optional(),
  include_generated: z.boolean().optional(),
  include_dependencies: z.boolean().optional(),
  cursor: z.string().optional().describe("Opaque cursor returned by a previous repo_tree call with the same path and filters.")
});
export type RepoTreeInput = z.input<typeof RepoTreeInputSchema>;

const RepoSummarySchema = z.object({
  repo_id: z.string(),
  display_name: z.string(),
  root: z.string()
});

export const RepoListResultSchema = z.object({
  repos: z.array(RepoSummarySchema)
});
