import { relative } from "node:path";
import type { GitBranchesResult, GitCreateBranchInput } from "../contracts/git.contract.js";
import { GitShaSchema } from "../contracts/git-remote.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";
import { runGitBounded } from "./git-exec.js";
import { OperationsPolicy } from "./operations-policy.js";
import type { RootRegistry } from "./root-registry.js";

const MAX_BRANCHES = 200;

async function inspect(root: string, args: string[]): Promise<string> {
  const { stdout } = await runGitBounded({
    root, args, max_stdout_bytes: 1024 * 1024,
    env: { PATH: process.env.PATH ?? "", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
  }).catch(() => {
    // Worktree diagnostics can contain other (unregistered) checkout paths.
    throw new RepoReaderError("GIT_ERROR", "Cannot inspect Git branches and worktrees.");
  });
  return stdout;
}

async function commonDir(root: string): Promise<string> {
  const lines = (await inspect(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).split(/\r?\n/);
  if (lines.length !== 3 || !isAbsoluteHostPath(lines[0]) || relative(root, lines[0]) !== "" || !isAbsoluteHostPath(lines[1])) {
    throw new RepoReaderError("GIT_ERROR", "The approved repository must be a Git worktree root.");
  }
  return lines[1];
}

export async function gitBranches(registry: RootRegistry, repoId: string): Promise<GitBranchesResult> {
  const { root } = registry.get(repoId);
  const common = await commonDir(root);
  const [refs, entries] = await Promise.all([
    inspect(root, ["for-each-ref", "--sort=refname", `--count=${MAX_BRANCHES + 1}`,
      "--format=%(refname:strip=2)%00%(objectname)%00%(upstream)", "--", "refs/heads/"]),
    inspect(root, ["worktree", "list", "--porcelain", "-z"])
  ]);
  const lines = refs.split(/\r?\n/).filter(Boolean);
  const branches = lines.slice(0, MAX_BRANCHES).map(line => {
    const [branch, sha, upstream_ref] = line.split("\0");
    return { branch, sha, ...(upstream_ref ? { upstream_ref } : {}) };
  });

  const approved = registry.list();
  const worktrees: GitBranchesResult["worktrees"] = [];
  for (const record of entries.split("\0\0")) {
    const [entry, ...fields] = record.split("\0");
    if (!entry.startsWith("worktree ")) continue;
    const path = entry.slice("worktree ".length);
    // Git's list is not a path grant. Never open, resolve or return a listed path.
    if (!isAbsoluteHostPath(path)) continue;
    const registered = approved.find(repo => relative(repo.root, path) === "");
    if (!registered) continue;
    const repo = registry.get(registered.repo_id);
    if (repo.root !== registered.root || (repo.root !== root && relative(common, await commonDir(repo.root)) !== "")) continue;
    const { enabled, git_stage_enabled, git_commit_enabled } = new OperationsPolicy(repo.operations).config;
    const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const head = fields.find(field => field.startsWith("HEAD "))?.slice(5);
    worktrees.push({
      repo_id: repo.repo_id, ...(branch ? { branch } : {}),
      ...(head && GitShaSchema.safeParse(head).success && !/^0+$/.test(head) ? { head_sha: head } : {}),
      detached: fields.includes("detached"),
      stage_commit_enabled: enabled && git_stage_enabled && git_commit_enabled
    });
  }
  return { branches, truncated: lines.length > MAX_BRANCHES, worktrees };
}

// Create at the current tip only. No arbitrary start point, other checkout,
// forced replacement, submodule checkout, upstream configuration or push.
export async function createGitBranch(registry: RootRegistry, { repo_id, branch, expected_head_sha }: GitCreateBranchInput) {
  const { root, operations } = registry.get(repo_id);
  if (!operations?.enabled || !operations.git_branch_enabled) {
    throw new RepoReaderError("OPERATIONS_DISABLED", "Local branch creation requires operations.enabled and git_branch_enabled.");
  }
  await commonDir(root);
  const head = async () => (await inspect(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (await head() !== expected_head_sha) {
    throw new RepoReaderError("GIT_HEAD_MISMATCH", "Current HEAD does not match expected_head_sha.");
  }
  await inspect(registry.get(repo_id).root, ["switch", "--no-track", "--no-recurse-submodules", "-c", branch])
    .catch(() => { throw new RepoReaderError("GIT_ERROR", "Git could not confirm branch creation. Check repo_git_branches and repo_git_status."); });
  if ((await inspect(root, ["symbolic-ref", "HEAD"])).trim() !== `refs/heads/${branch}` || await head() !== expected_head_sha) {
    throw new RepoReaderError("GIT_HEAD_MISMATCH", "The checkout changed during branch creation. Check repo_git_status.");
  }
  return { ok: true as const, branch, head_sha: expected_head_sha };
}
