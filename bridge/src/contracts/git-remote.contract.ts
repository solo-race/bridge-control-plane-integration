import { z } from "zod";
import { RepoInputSchema } from "./repo.contract.js";

const RemoteSchema = z.string().max(128).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)
  .refine(name => !name.includes("..") && !name.endsWith(".") && !name.endsWith(".lock"), "Invalid remote name.");

// Keep Unicode property escapes out of JSON Schema: not all MCP clients support them.
const shortBranch = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_./@+-]*$/u;
export const GitBranchSchema = z.string().min(1).max(255)
  .refine(name => shortBranch.test(name) && name !== "HEAD" && !name.startsWith("refs/") && !name.endsWith(".") && !name.includes("..")
    && name.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock")),
  "Expected a short Git branch name, not a ref, revision or refspec.");

export const GitShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const ExpectedHeadSchema = GitShaSchema.optional().describe("Reject the action if the local HEAD no longer matches this commit.");
const RemoteInputSchema = RepoInputSchema.extend({
  remote: RemoteSchema.optional().describe("Configured Git remote name, not a URL. Defaults to origin.")
}).strict();

export const GitFetchInputSchema = RemoteInputSchema.extend({
  branch: GitBranchSchema.optional().describe("Fetch one short branch name. Omit to refresh all remote-tracking branches.")
});

export const GitPullInputSchema = RemoteInputSchema.extend({
  branch: GitBranchSchema.optional().describe("Remote branch to merge into the current branch. Defaults to the current branch name."),
  expected_head_sha: ExpectedHeadSchema,
  ff_only: z.boolean().optional().describe("Only fast-forward instead of the default --no-ff merge. Refuse divergent histories.")
});

export const GitPushInputSchema = RemoteInputSchema.extend({
  branch: GitBranchSchema.describe("Required single destination branch for local HEAD, e.g. feature/fix. No refspecs or tags."),
  expected_head_sha: ExpectedHeadSchema,
  force: z.boolean().optional().describe("Only when explicitly requested by the user: use --force-with-lease for this branch. Defaults to false.")
});

const RemoteResultSchema = z.object({ ok: z.literal(true), remote: RemoteSchema });

export const GitFetchResultSchema = RemoteResultSchema.extend({
  branch: GitBranchSchema.optional(),
  fetched_sha: GitShaSchema.optional().describe("Fetched commit when a single branch was requested.")
});

export const GitPullResultSchema = RemoteResultSchema.extend({
  branch: GitBranchSchema,
  local_branch: GitBranchSchema,
  fetched_sha: GitShaSchema,
  head_before: GitShaSchema,
  head_after: GitShaSchema,
  strategy: z.enum(["no-ff", "ff-only"])
});

export const GitPushResultSchema = RemoteResultSchema.extend({
  branch: GitBranchSchema,
  head_sha: GitShaSchema,
  force_with_lease: z.boolean().describe("Whether a branch-scoped force-with-lease was requested.")
});

export type GitFetchInput = z.infer<typeof GitFetchInputSchema>;
export type GitPullInput = z.infer<typeof GitPullInputSchema>;
export type GitPushInput = z.infer<typeof GitPushInputSchema>;
export type GitFetchResult = z.infer<typeof GitFetchResultSchema>;
export type GitPullResult = z.infer<typeof GitPullResultSchema>;
export type GitPushResult = z.infer<typeof GitPushResultSchema>;
