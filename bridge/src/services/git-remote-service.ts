import { devNull } from "node:os";
import {
  GitBranchSchema, GitShaSchema,
  type GitFetchInput, type GitFetchResult, type GitPullInput, type GitPullResult,
  type GitPushInput, type GitPushResult
} from "../contracts/git-remote.contract.js";
import { AGENT_RUNNER_RUNS_DIR } from "../policies/delegation-control-artifacts.js";
import { hasShipOperations } from "../policies/operations-defaults.js";
import { RepoReaderError } from "../runtime/errors.js";
import { assertWorktreePaths, gitOperationEnv } from "./git-operation-safety.js";
import { exactBranchSha, localSourceRef } from "./git-refs.js";
import { OperationsPolicy } from "./operations-policy.js";
import { runProcessWithTail } from "./process-exec.js";
import type { RepositoryBinding } from "./root-registry.js";

const TAIL_BYTES = 16 * 1024;
const PATH_LIST_BYTES = 4 * 1024 * 1024;
// Git can expand even refs/heads/name to e.g. refs/heads/refs/heads/name.
// Exclude every alternate namespace before updating any named ref.
const EXCLUDE_REF_ALIASES = ["^refs/heads/refs/*", "^refs/tags/*", "^refs/remotes/*", "^refs/refs/*"];

// A file replacing a directory can remove its descendants, and vice versa.
function pathsOverlap(left: Set<string>, right: Set<string>): boolean {
  function hasAncestor(paths: Set<string>, candidates: Set<string>) {
    for (const path of paths) {
      for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
        if (candidates.has(path.slice(0, end))) return true;
      }
    }
    return false;
  }
  return hasAncestor(left, right) || hasAncestor(right, left);
}

export class GitRemoteService {
  private readonly root: string;
  private readonly policy: OperationsPolicy;

  constructor(
    private readonly binding: RepositoryBinding,
    private readonly signal?: AbortSignal,
    private readonly timeoutMs = 120_000
  ) {
    this.root = binding.repo.root;
    this.policy = new OperationsPolicy(binding.repo.operations);
  }

  async fetch({ remote = "origin", branch }: GitFetchInput): Promise<GitFetchResult> {
    await this.checkRemote(remote);
    if (branch) return { ok: true, remote, branch, fetched_sha: await this.fetchBranch(remote, branch) };
    await this.fetchRefs(remote);
    return { ok: true, remote };
  }

  async pull(args: GitPullInput): Promise<GitPullResult> {
    const remote = args.remote ?? "origin";
    await this.checkRemote(remote);
    const local_branch = await this.currentBranch();
    const branch = args.branch ?? local_branch;
    const head_before = await this.head(args.expected_head_sha);
    await this.assertClean();
    const fetched_sha = await this.fetchBranch(remote, branch);
    const { paths, deleted } = await this.mergePaths(head_before, fetched_sha, args.ff_only);
    await this.assertClean();
    // A prospective path list is not a filesystem approval. Validate its
    // parents in one fresh pass after the status check.
    this.binding.assertCurrent();
    await assertWorktreePaths(this.root, paths, deleted);
    // The checkout can change during either fetch or the parent walk.
    if (await this.currentBranch() !== local_branch) {
      throw new RepoReaderError("GIT_HEAD_MISMATCH", "The checked-out branch changed while preparing the pull.");
    }
    await this.head(head_before);
    const strategy = args.ff_only ? "ff-only" : "no-ff";
    try {
      await this.git([
        "-c", `branch.${local_branch}.mergeOptions=`, "-c", "rerere.enabled=false", "-c", "submodule.recurse=false",
        "-c", "merge.default=text", "merge", "--strategy=ort", `--${strategy}`, "--no-edit", "--no-autostash", "--no-overwrite-ignore",
        "-m", `Merge remote-tracking branch '${remote}/${branch}'`, "--", fetched_sha
      ], args.ff_only ? "Git could not fast-forward the current branch." : "Git merge failed. Inspect local Git status before retrying.");
    } catch (error) {
      if (this.signal?.aborted) throw error;
      if (await this.git(["ls-files", "--unmerged", "-z"])) {
        throw new RepoReaderError("GIT_MERGE_CONFLICT", "Pull stopped at merge conflicts. Resolve or abort the merge locally.");
      }
      throw error;
    }
    return { ok: true, remote, branch, local_branch, fetched_sha, head_before, head_after: await this.head(), strategy };
  }

  async push({ remote = "origin", branch, source_ref, expected_source_sha, expected_head_sha, force = false }: GitPushInput): Promise<GitPushResult> {
    this.policy.assertPushAllowed(force);
    await this.checkRemote(remote, true);
    await this.checkTrackingRef(remote, branch);
    const source = localSourceRef(source_ref);
    const head_sha = source === "HEAD" || expected_head_sha
      ? await this.head(expected_head_sha)
      : (await this.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], undefined, { exitCodes: [0, 1] })).trim() || undefined;
    const source_sha = source === "HEAD" ? head_sha! : await exactBranchSha(source, args => this.git(args));
    if (expected_source_sha && expected_source_sha !== source_sha) {
      throw new RepoReaderError("GIT_HEAD_MISMATCH", "The selected Git source does not match the expected commit.", {
        diagnostics: { source_ref: source, expected_source_sha, source_sha }
      });
    }
    const destination = `refs/heads/${branch}`;
    const update = force
      ? `--force-with-lease=${destination}:${await this.trackingSha(remote, branch)}`
      : "--no-force";
    // ^{commit} forces object resolution even if a local branch is named exactly like the SHA.
    const status = await this.git([
      "-c", `remote.${remote}.mirror=false`, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
      update, "--", remote, `${source_sha}^{commit}:${destination}`, ...EXCLUDE_REF_ALIASES
    ], "Git push failed. Check access and review the remote branch before retrying.", { transport: true });
    // Skipping an excluded alias also exits zero. Require an actual push status for this branch.
    if (!status.split("\n").some(line => /^[ *+=]\t/.test(line) && line.split("\t")[1].endsWith(`:${destination}`))) {
      throw new RepoReaderError("GIT_ERROR", "Git did not confirm the exact push destination. Check the remote before retrying.",
        { diagnostics: { outcome_unknown: true } });
    }
    return { ok: true, remote, branch, head_sha, source_ref: source, source_sha, force_with_lease: force };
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
    // Push writes tracking refs too. Only the same-named tracking ref was checked for redirects.
    const mappings = await this.git(["config", "--null", "--get-all", `remote.${remote}.fetch`],
      "Cannot inspect remote tracking configuration.", { exitCodes: [0, 1] });
    if (Buffer.byteLength(mappings) >= TAIL_BYTES || mappings.split("\0").some(mapping => {
      const [source, target] = mapping.replace(/^\+/, "").split(":");
      return target && (!source.startsWith("refs/heads/")
        || target !== `refs/remotes/${remote}/${source.slice("refs/heads/".length)}`);
    })) {
      throw new RepoReaderError("GIT_ERROR", "Push requires name-preserving tracking mappings for the selected remote.");
    }
  }

  private fetchRefs(remote: string, branch = "*"): Promise<string> {
    const named = branch !== "*";
    // Restrict updates to this remote's tracking namespace, irrespective of remote.*.fetch.
    return this.git([
      "fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--refmap=",
      ...(named ? ["--porcelain", "--verbose"] : []), "--", remote,
      `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`, ...(named ? EXCLUDE_REF_ALIASES : [])
    ], "Git fetch failed. Check the configured remote, branch and Git credentials.", { transport: true });
  }

  private async fetchBranch(remote: string, branch: string): Promise<string> {
    await this.checkTrackingRef(remote, branch);
    const status = await this.fetchRefs(remote, branch);
    // Use this fetch's receipt, never an old or concurrently changed tracking tip.
    for (const line of status.split(/\r?\n/)) {
      if (!/^[ *+=] /.test(line)) continue;
      const [, sha, ref] = line.slice(2).split(" ");
      if (ref === `refs/remotes/${remote}/${branch}` && GitShaSchema.safeParse(sha).success) return sha;
    }
    throw new RepoReaderError("GIT_ERROR", "Git did not confirm a fetch of the exact remote branch.",
      { diagnostics: { outcome_unknown: true } });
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

  private async mergePaths(head: string, fetched: string, ffOnly = false) {
    // ORT can redirect incoming files after a directory rename and overwrite ignored
    // paths even with --no-overwrite-ignore. Preview the merge without touching the index.
    const [tree, ...conflicts] = ffOnly ? [fetched] : await this.pathList([
      "-c", "merge.default=text", "merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", "HEAD", fetched
    ], [0, 1]);
    if (!GitShaSchema.safeParse(tree).success) {
      throw new RepoReaderError("GIT_ERROR", "Cannot determine the prospective merge tree.");
    }
    const changes = await this.pathList([
      "diff", "--no-ext-diff", "--ignore-submodules=none", "--no-renames", "--name-status", "-z", head, tree, "--"
    ]);
    // With rename detection disabled every status has exactly one path.
    const paths = [...conflicts];
    const deleted = new Set<string>();
    for (let i = 0; i < changes.length; i += 2) {
      const path = changes[i + 1];
      if (!path) throw new RepoReaderError("GIT_ERROR", "Cannot determine the prospective merge paths.");
      paths.push(path);
      if (changes[i] === "D") deleted.add(path);
    }
    const changed = new Set(paths.map(path => path.normalize().toLowerCase()));
    if (pathsOverlap(changed, new Set([AGENT_RUNNER_RUNS_DIR]))) {
      throw new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Pull cannot modify private delegation run state.");
    }
    // Unlike ls-files --ignored --directory, this includes ignored children
    // of untracked directories that also contain ordinary untracked files.
    const status = await this.pathList(["status", "--porcelain=v1", "--ignored=matching", "--untracked-files=normal", "-z"]);
    const ignored = new Set(status.filter(entry => entry.startsWith("!! ")).map(entry => entry.slice(3).normalize().toLowerCase()));
    if (pathsOverlap(changed, ignored)) {
      throw new RepoReaderError("GIT_ERROR", "Incoming changes overlap ignored local files or directories. Inspect them before pulling.");
    }
    // Untracked directories may contain separately owned checkouts that
    // don't show up as ignored. The caller must validate the actual paths.
    return { paths, deleted };
  }

  private async pathList(args: string[], exitCodes = [0]): Promise<string[]> {
    const failure = "Cannot safely inspect paths before merging.";
    const output = await this.git(args, failure, { exitCodes, tailBytes: PATH_LIST_BYTES });
    if (Buffer.byteLength(output) >= PATH_LIST_BYTES || output.includes("\uFFFD")) {
      throw new RepoReaderError("GIT_ERROR", failure);
    }
    return output.split("\0").filter(Boolean).map(path => path.replace(/\/$/, ""));
  }

  private async git(
    args: string[],
    failure = "Cannot inspect the Git worktree.",
    options: { transport?: boolean; exitCodes?: number[]; tailBytes?: number } = {}
  ): Promise<string> {
    const env = gitOperationEnv();
    // Determine ancestry from actual commits: local history overrides can bypass --no-force.
    env.GIT_NO_REPLACE_OBJECTS = "1";
    env.GIT_GRAFT_FILE = devNull;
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
    // Keep the identity check immediately before spawning, including for
    // synchronous tool calls and for the merge after a long fetch.
    this.binding.assertCurrent();
    const diagnostics = { outcome_unknown: Boolean(options.transport) };
    const result = await runProcessWithTail({
      executable: "git", args, cwd: this.root, env, signal: this.signal, timeout_ms: this.timeoutMs,
      tail_bytes: options.tailBytes ?? TAIL_BYTES
    }).catch(() => {
      throw new RepoReaderError("GIT_ERROR", this.signal?.aborted
        ? "Git action cancelled. Check local and remote state before retrying."
        : failure, { diagnostics });
    });
    // Git and its helpers can include credential-bearing URLs in either stream.
    if (result.timed_out) {
      throw new RepoReaderError("GIT_ERROR", "Git timed out. Check repository state before retrying.",
        { diagnostics: { timed_out: true } });
    }
    if (result.exit_code === undefined || !(options.exitCodes ?? [0]).includes(result.exit_code)) {
      throw new RepoReaderError("GIT_ERROR", failure, { diagnostics });
    }
    return result.stdout_tail;
  }
}
