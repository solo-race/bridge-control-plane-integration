import {
  GitBranchSchema, GitFetchInputSchema, GitPullInputSchema, GitPushInputSchema,
  type GitFetchInput, type GitFetchResult, type GitPullInput, type GitPullResult,
  type GitPushInput, type GitPushResult
} from "../contracts/git-remote.contract.js";
import { hasShipOperations } from "../policies/operations-defaults.js";
import { RepoReaderError } from "../runtime/errors.js";
import { gitOperationEnv } from "./git-operation-safety.js";
import type { OperationsPolicy } from "./operations-policy.js";
import { runProcessWithTail } from "./process-exec.js";

const TAIL_BYTES = 16 * 1024;

export class GitRemoteService {
  constructor(private readonly root: string, private readonly policy: OperationsPolicy) {}

  async fetch(input: GitFetchInput): Promise<GitFetchResult> {
    const { remote = "origin", branch } = GitFetchInputSchema.parse(input);
    await this.checkRemote(remote);
    await this.fetchBranches(remote, branch);
    if (!branch) return { ok: true, remote };
    return { ok: true, remote, branch, fetched_sha: await this.trackingSha(remote, branch) };
  }

  async pull(input: GitPullInput): Promise<GitPullResult> {
    const args = GitPullInputSchema.parse(input);
    const remote = args.remote ?? "origin";
    await this.checkRemote(remote);
    const local_branch = await this.currentBranch();
    const branch = args.branch ?? local_branch;
    const head_before = await this.head(args.expected_head_sha);
    await this.assertClean();
    await this.fetchBranches(remote, branch);
    const fetched_sha = await this.trackingSha(remote, branch);
    await this.checkIgnoredPaths(head_before, fetched_sha);
    // The worktree may have changed while the transport was running.
    if (await this.currentBranch() !== local_branch) {
      throw new RepoReaderError("GIT_HEAD_MISMATCH", "The checked-out branch changed during fetch.");
    }
    await this.head(head_before);
    await this.assertClean();
    const strategy = args.ff_only ? "ff-only" : "no-ff";
    try {
      await this.git([
        "-c", `branch.${local_branch}.mergeOptions=`, "-c", "rerere.enabled=false", "-c", "submodule.recurse=false",
        "-c", "merge.default=text", "merge", "--strategy=ort", `--${strategy}`, "--no-edit", "--no-autostash", "--no-overwrite-ignore",
        "-m", `Merge remote-tracking branch '${remote}/${branch}'`, "--", fetched_sha
      ], args.ff_only ? "Git could not fast-forward the current branch." : "Git merge failed. Inspect local Git status before retrying.");
    } catch (error) {
      if (await this.git(["ls-files", "--unmerged", "-z"])) {
        throw new RepoReaderError("GIT_MERGE_CONFLICT", "Pull stopped at merge conflicts. Resolve or abort the merge locally.");
      }
      throw error;
    }
    return { ok: true, remote, branch, local_branch, fetched_sha, head_before, head_after: await this.head(), strategy };
  }

  async push(input: GitPushInput): Promise<GitPushResult> {
    const { remote = "origin", branch, expected_head_sha, force = false } = GitPushInputSchema.parse(input);
    await this.checkRemote(remote, true);
    await this.checkTrackingRef(remote, branch);
    const head_sha = await this.head(expected_head_sha);
    const destination = `refs/heads/${branch}`;
    const update = force
      ? `--force-with-lease=${destination}:${await this.trackingSha(remote, branch)}`
      : "--no-force";
    // ^{commit} forces object resolution even if a local branch is named exactly like the SHA.
    await this.git([
      "-c", `remote.${remote}.mirror=false`, "push", "--no-follow-tags", "--recurse-submodules=no",
      update, "--", remote, `${head_sha}^{commit}:${destination}`
    ], "Git push failed. Check access and review the remote branch before retrying.", { transport: true });
    return { ok: true, remote, branch, head_sha, force_with_lease: force };
  }

  private async checkRemote(remote: string, push = false): Promise<void> {
    if (!hasShipOperations(this.policy.config)) {
      throw new RepoReaderError("OPERATIONS_DISABLED", "Git remote actions require ship mode.");
    }
    const worktree = await this.git(["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
    if (worktree.trim() !== "true") {
      throw new RepoReaderError("GIT_ERROR", "The approved repository must be a Git worktree root.");
    }
    // With a URL-less remote section Git can interpret the name as a local path.
    const missingRemote = "The requested Git remote is not configured.";
    const configured = await this.git(["config", "--get", `remote.${remote}.url`], missingRemote);
    if (!configured.trim()) throw new RepoReaderError("GIT_ERROR", missingRemote);
    if (!push) return;
    const url = await this.git(["remote", "get-url", "--push", "--all", "--", remote], missingRemote);
    if (!url.trim() || Buffer.byteLength(url) >= TAIL_BYTES || url.trimEnd().includes("\n")) {
      throw new RepoReaderError("GIT_ERROR", "The remote must have a single destination for this action.");
    }
    // Git also writes local tracking refs after push. Custom fetch mappings can target local heads.
    const mappings = await this.git(["config", "--null", "--get-all", `remote.${remote}.fetch`],
      "Cannot inspect remote tracking configuration.", { exitCodes: [0, 1] });
    if (Buffer.byteLength(mappings) >= TAIL_BYTES || mappings.split("\0").some(mapping => {
      const target = mapping.split(":")[1];
      return target && !target.startsWith(`refs/remotes/${remote}/`);
    })) {
      throw new RepoReaderError("GIT_ERROR", "Push requires tracking mappings confined to the selected remote.");
    }
  }

  private async fetchBranches(remote: string, branch = "*"): Promise<void> {
    if (branch !== "*") await this.checkTrackingRef(remote, branch);
    // Restrict updates to this remote's tracking namespace, irrespective of remote.*.fetch.
    await this.git([
      "fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--refmap=", "--", remote,
      `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`
    ], "Git fetch failed. Check the configured remote, branch and Git credentials.", { transport: true });
  }

  private async checkTrackingRef(remote: string, branch: string): Promise<void> {
    // A named fetch follows a symbolic tracking ref, potentially rewriting a local branch.
    await this.git(["symbolic-ref", "--quiet", `refs/remotes/${remote}/${branch}`],
      "A remote-tracking branch cannot be a symbolic ref.", { exitCodes: [1] });
  }

  private async trackingSha(remote: string, branch: string): Promise<string> {
    return (await this.git(["show-ref", "--verify", "--hash", "--", `refs/remotes/${remote}/${branch}`],
      "No cached remote tip. Fetch and review the destination branch first.")).trim();
  }

  private async currentBranch(): Promise<string> {
    const ref = await this.git(["symbolic-ref", "--quiet", "HEAD"], "Pull requires a checked-out local branch.");
    return GitBranchSchema.parse(ref.trimEnd().replace(/^refs\/heads\//, ""));
  }

  private async head(expected?: string): Promise<string> {
    const head = (await this.git(["rev-parse", "--verify", "HEAD^{commit}"], "A local commit is required.")).trim();
    if (expected && expected !== head) {
      throw new RepoReaderError("GIT_HEAD_MISMATCH", "Current HEAD does not match the expected commit.", {
        diagnostics: { expected_head_sha: expected, head_sha: head }
      });
    }
    return head;
  }

  private async assertClean(): Promise<void> {
    if (await this.git(["status", "--porcelain=v1", "--untracked-files=no", "-z"])) {
      throw new RepoReaderError("GIT_ERROR", "Pull requires a clean index and tracked worktree.");
    }
  }

  private async checkIgnoredPaths(head: string, fetched: string): Promise<void> {
    // A non-fast-forward merge can overwrite ignored files even with --no-overwrite-ignore.
    const ignored = await this.git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"]);
    if (!ignored) return;
    if (Buffer.byteLength(ignored) >= TAIL_BYTES || ignored.includes("\uFFFD")) {
      throw new RepoReaderError("GIT_ERROR", "Cannot safely inspect ignored paths before merging.");
    }
    const paths = ignored.slice(0, -1).split("\0").map(path => path.replace(/\/$/, ""));
    await this.git([
      "--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-renames", "--diff-filter=A", head, fetched, "--", ...paths
    ], "Incoming changes overlap ignored local files or directories. Inspect them before pulling.");
  }

  private async git(
    args: string[],
    failure = "Cannot inspect the Git worktree.",
    options: { transport?: boolean; exitCodes?: number[] } = {}
  ): Promise<string> {
    const env = gitOperationEnv();
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_ASKPASS = "";
    env.SSH_ASKPASS_REQUIRE = "never";
    if (options.transport) {
      env.GH_PROMPT_DISABLED = "1";
      env.GCM_INTERACTIVE = "Never";
      for (const key of ["SSH_AUTH_SOCK", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN",
        "GITHUB_ENTERPRISE_TOKEN", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
        if (process.env[key]) env[key] = process.env[key];
      }
    }
    const result = await runProcessWithTail({
      executable: "git", args, cwd: this.root, env, timeout_ms: 120_000, tail_bytes: TAIL_BYTES
    });
    // Git and its helpers can include credential-bearing URLs in either stream.
    if (result.timed_out) throw new RepoReaderError("GIT_ERROR", "Git timed out. Check repository state before retrying.");
    if (result.exit_code === undefined || !(options.exitCodes ?? [0]).includes(result.exit_code)) {
      throw new RepoReaderError("GIT_ERROR", failure);
    }
    return result.stdout_tail;
  }
}
