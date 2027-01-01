import { z } from "zod";
import { RepoInputSchema } from "./repo.contract.js";

export const RemoteSchema = z.string().max(128).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)
  .refine(name => !name.includes("..") && !name.endsWith(".") && !name.endsWith(".lock"), "Invalid remote name.");

// Keep Unicode property escapes out of JSON Schema: not all MCP clients support them.
const shortBranch = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_./@+-]*$/u;
export const GitBranchSchema = z.string().min(1).max(255)
  .refine(name => shortBranch.test(name) && name !== "HEAD" && !name.startsWith("refs/") && !name.endsWith(".") && !name.includes("..")
    && name.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock")),
  "Expected a short Git branch name, not a ref, revision or refspec.");

export const GitShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const GitSourceRefSchema = z.string().max(266)
  .refine(ref => ref === "HEAD" || GitBranchSchema.safeParse(ref.replace(/^refs\/heads\//, "")).success,
    "Expected HEAD, a local branch name or refs/heads/<branch>.")
  .describe("Local source: HEAD (default), a short branch name or refs/heads/<branch>. No revision expressions.");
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
  branch: GitBranchSchema.describe("Required single destination branch, e.g. feature/fix. No refspecs or tags."),
  source_ref: GitSourceRefSchema.optional(),
  expected_source_sha: GitShaSchema.optional().describe("Reject if the selected local source has moved."),
  expected_head_sha: ExpectedHeadSchema,
  force: z.boolean().optional().describe("Only on user request with local git_push_mode=force-with-lease. Uses this branch's cached tip. Defaults to false.")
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
  head_sha: GitShaSchema.optional().describe("Checkout HEAD, absent for an unborn checkout."),
  source_ref: GitSourceRefSchema,
  source_sha: GitShaSchema.describe("Pinned commit sent to the destination."),
  force_with_lease: z.boolean().describe("Whether a branch-scoped force-with-lease was requested.")
});

export type GitFetchInput = z.infer<typeof GitFetchInputSchema>;
export type GitPullInput = z.infer<typeof GitPullInputSchema>;
export type GitPushInput = z.infer<typeof GitPushInputSchema>;
export type GitFetchResult = z.infer<typeof GitFetchResultSchema>;
export type GitPullResult = z.infer<typeof GitPullResultSchema>;
export type GitPushResult = z.infer<typeof GitPushResultSchema>;

// Only long-running actions need a client-chosen ID. Keep the original synchronous
// contracts (including cancellation) intact and reuse their exact argument sets.
export const GitOperationInputSchema = RepoInputSchema.extend({
  operation_id: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/).describe("Unique client ID. Never reuse it to retry a write.")
}).strict();

const GitRequestSchema = z.discriminatedUnion("action", [
  GitFetchInputSchema.omit({ repo_id: true }).extend({ action: z.literal("fetch") }),
  GitPullInputSchema.omit({ repo_id: true }).extend({ action: z.literal("pull") }),
  GitPushInputSchema.omit({ repo_id: true }).extend({ action: z.literal("push") })
]);

export const GitStartInputSchema = GitOperationInputSchema.extend({
  request: GitRequestSchema,
  timeout_ms: z.number().int().min(1_000).max(1_800_000).optional().describe("Total execution deadline. Defaults to 15 minutes, maximum 30 minutes.")
});

export const GitOperationResultSchema = GitOperationInputSchema.extend({
  request: GitRequestSchema,
  started_at: z.iso.datetime(),
  deadline_at: z.iso.datetime(),
  completed_at: z.iso.datetime().optional(),
  status: z.enum(["running", "succeeded", "failed", "unknown"]).describe("Last recorded outcome. Unknown includes timeouts; inspect state before any new action."),
  result: z.union([GitPushResultSchema.strict(), GitPullResultSchema.strict(), GitFetchResultSchema.strict()]).optional(),
  error: z.object({ code: z.string(), message: z.string(), retryable: z.literal(false) }).optional()
});

export type GitOperationInput = z.infer<typeof GitOperationInputSchema>;
export type GitStartInput = z.infer<typeof GitStartInputSchema>;
export type GitOperationResult = z.infer<typeof GitOperationResultSchema>;
