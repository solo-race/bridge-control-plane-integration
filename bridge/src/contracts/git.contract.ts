import { z } from "zod";
import { RepoInputSchema } from "./repo.contract.js";
import { GitBranchSchema, GitShaSchema, GitSourceRefSchema, RemoteSchema } from "./git-remote.contract.js";

export const GitStatusInputSchema = RepoInputSchema;

export const GitBranchesInputSchema = RepoInputSchema.strict();
export const GitBranchesResultSchema = z.object({
  branches: z.array(z.object({
    branch: z.string(),
    sha: GitShaSchema,
    upstream_ref: z.string().optional().describe("Configured upstream ref, not a live remote observation.")
  })),
  truncated: z.boolean(),
  worktrees: z.array(z.object({
    repo_id: z.string().describe("Use this separately registered ID for status, diff or authorized commits."),
    branch: z.string().optional(),
    head_sha: GitShaSchema.optional(),
    detached: z.boolean(),
    stage_commit_enabled: z.boolean()
  }))
});
export type GitBranchesResult = z.infer<typeof GitBranchesResultSchema>;

export const GitCreateBranchInputSchema = RepoInputSchema.extend({
  branch: GitBranchSchema.describe("New local branch to create and switch to in the registered checkout."),
  expected_head_sha: GitShaSchema.describe("Current commit from repo_git_status. No other starting point is accepted.")
}).strict();
export type GitCreateBranchInput = z.infer<typeof GitCreateBranchInputSchema>;
export const GitCreateBranchResultSchema = z.object({
  ok: z.literal(true),
  branch: GitBranchSchema,
  head_sha: GitShaSchema
});

export const GitAheadBehindInputSchema = RepoInputSchema.extend({
  source_ref: GitSourceRefSchema.optional(),
  remote: RemoteSchema.optional().describe("Cached remote name. Defaults to origin."),
  origin_branch: GitBranchSchema.optional().describe("Branch on the selected remote. Defaults to the selected local branch; required for detached HEAD.")
}).strict();
export type GitAheadBehindInput = z.infer<typeof GitAheadBehindInputSchema>;

export const GitAheadBehindResultSchema = z.object({
  origin_ref: z.string().describe("Cached local remote-tracking ref used for comparison."),
  source_ref: GitSourceRefSchema,
  source_sha: GitShaSchema,
  remote_sha: GitShaSchema,
  ahead: z.number().int().nonnegative().describe("Commits reachable only from the selected local source."),
  behind: z.number().int().nonnegative().describe("Commits reachable only from the cached remote ref.")
});

export const GitDiffInputSchema = RepoInputSchema.extend({
  base: z.string().optional().describe("Second-pass refinement for comparing from a specific base ref. Omit on the first diff call."),
  compare: z.string().optional().describe("Second-pass refinement for comparing to a specific ref. Omit on the first diff call."),
  staged: z.boolean().optional().describe("Second-pass refinement to focus on staged changes only. Omit on the first diff call."),
  unstaged: z.boolean().optional().describe("Second-pass refinement to focus on unstaged changes only. Omit on the first diff call."),
  paths: z.array(z.string()).optional().describe("Second-pass refinement for explicit repo-relative paths. Omit on the first diff call unless the user asks for specific paths."),
  max_bytes: z.number().int().positive().optional().describe("Second-pass refinement for output size when the default diff is truncated or too broad. Omit on the first diff call."),
  max_files: z.number().int().positive().optional().describe("Limit the actual changed paths loaded from Git before diff content is produced."),
  context_lines: z.number().int().min(0).max(20).optional().describe("Second-pass refinement for hunk context when the default diff needs more or less context. Omit on the first diff call.")
});
export type GitDiffInput = z.infer<typeof GitDiffInputSchema>;

export const GitStatusResultSchema = z.object({
  branch: z.string(),
  head_sha: z.string(),
  clean: z.boolean(),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  files: z.array(z.object({
    path: z.string(),
    original_path: z.string().optional(),
    index: z.string(),
    worktree: z.string()
  }))
});

export const GitDiffResultSchema = z.object({
  base: z.string().optional(),
  compare: z.string().optional(),
  staged: z.boolean().optional(),
  unstaged: z.boolean().optional(),
  files: z.array(z.object({
    path: z.string(),
    original_path: z.string().optional(),
    status: z.string().optional(),
    hunks: z.array(z.string())
  })),
  total_file_count: z.number().int().nonnegative(),
  truncation_reason: z.enum(["max_files", "max_bytes", "max_files+max_bytes"]).optional(),
  truncated: z.boolean(),
  warnings: z.array(z.string()).default([])
});
