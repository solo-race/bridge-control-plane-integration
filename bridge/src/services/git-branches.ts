import { relative } from "node:path";
import type { GitBranchesResult, GitCreateBranchInput } from "../contracts/git.contract.js";
import { GitShaSchema } from "../contracts/git-remote.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";
import { runGitBounded } from "./git-exec.js";
import { OperationsPolicy } from "./operations-policy.js";
import type { RootRegistry } from "./root-registry.js";

const MAX_BRANCHES = 200;

function failureReason(error: RepoReaderError): string {
  // Use fixed descriptions, never return Git stderr: it may include private paths or config.
  if (/^fatal: a branch named '[^\r\n]+' already exists(?:\r?\n|$)/.test(error.message)) return "Git reports that the branch already exists.";
  if (error.message.startsWith("fatal: cannot lock ref ")) return "Git could not lock the branch ref.";
  if (error.message.startsWith("fatal: not a git repository")) return "Git found no repository.";
  if (error.message === "fatal: Needed a single revision") return "Git could not resolve HEAD to a commit.";
  if (error.code === "SIZE_LIMIT_EXCEEDED") return "Git output exceeded the inspection limit.";
  const { exit_code, signal } = error.diagnostics;
  if (typeof exit_code === "number") return `Git exited with status ${exit_code}.`;
  return signal ? "Git was interrupted." : "Git could not be started.";
}

async function inspect(root: string, args: string[], failure: string): Promise<string> {
  try {
    const { stdout } = await runGitBounded({
      root, args, max_stdout_bytes: 1024 * 1024,
      env: { PATH: process.env.PATH ?? "", LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
    });
    return stdout;
  } catch (error) {
    if (!(error instanceof RepoReaderError)) throw error;
    throw new RepoReaderError(error.code, `${failure} ${failureReason(error)}`, { diagnostics: error.diagnostics });
  }
}

async function worktreeDetail(root: string, args: string[], failure: string): Promise<string> {
  const lines = (await inspect(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", ...args], failure)).split(/\r?\n/);
  if (lines.length !== 3 || !isAbsoluteHostPath(lines[0]) || relative(root, lines[0]) !== "") {
    throw new RepoReaderError("GIT_ERROR", "The approved repository must be a Git worktree root.");
  }
  return lines[1]!;
}

async function commonDir(root: string): Promise<string> {
  const common = await worktreeDetail(root, ["--git-common-dir"], "Cannot inspect the Git worktree root.");
  if (!isAbsoluteHostPath(common)) throw new RepoReaderError("GIT_ERROR", "Git did not report an absolute common directory.");
  return common;
}

export async function gitBranches(registry: RootRegistry, repoId: string): Promise<GitBranchesResult> {
  const { root } = registry.get(repoId);
  const common = await commonDir(root);
  const [refs, entries] = await Promise.all([
    inspect(root, ["for-each-ref", "--sort=refname", `--count=${MAX_BRANCHES + 1}`,
      "--format=%(refname:strip=2)%00%(objectname)%00%(upstream)", "--", "refs/heads/"], "Cannot list local Git branches."),
    inspect(root, ["worktree", "list", "--porcelain", "-z"], "Cannot list Git worktrees.")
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
    // Legacy registrations need not have unique IDs. The ID must resolve to this checkout.
    if (repo.root !== registered.root || (repo.root !== root && relative(common, await commonDir(repo.root)) !== "")) continue;
    const { enabled, git_stage_enabled, git_commit_enabled } = new OperationsPolicy(repo.operations).config;
    const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const head = GitShaSchema.safeParse(fields.find(field => field.startsWith("HEAD "))?.slice(5));
    worktrees.push({
      repo_id: repo.repo_id, ...(branch ? { branch } : {}),
      ...(head.success && !/^0+$/.test(head.data) ? { head_sha: head.data } : {}),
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
  const head = await worktreeDetail(root, ["--verify", "HEAD^{commit}"], "Cannot verify the current Git HEAD.");
  if (head !== expected_head_sha) {
    throw new RepoReaderError("GIT_HEAD_MISMATCH", "Current HEAD does not match expected_head_sha.");
  }
  await inspect(registry.get(repo_id).root, ["switch", "--no-track", "--no-recurse-submodules", "-c", branch],
    "Git could not confirm branch creation. Check repo_git_branches and repo_git_status.");
  const ref = `refs/heads/${branch}`;
  // %(HEAD) marks the checked-out ref; require both the exact name and reviewed commit.
  const checkedOut = await inspect(registry.get(repo_id).root,
    ["for-each-ref", "--count=1", "--format=%(HEAD)%00%(refname)%00%(objectname)", "--", ref],
    "Cannot verify Git branch creation. Check repo_git_branches and repo_git_status.");
  if (checkedOut.trimEnd() !== `*\0${ref}\0${expected_head_sha}`) {
    throw new RepoReaderError("GIT_HEAD_MISMATCH", "The checkout changed during branch creation. Check repo_git_status.");
  }
  return { ok: true as const, branch, head_sha: expected_head_sha };
}
