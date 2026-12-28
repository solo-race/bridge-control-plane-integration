import ignore from "ignore";
import { lstat, opendir, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { runGitBounded } from "./git-exec.js";
import { IgnoreEngine } from "./ignore-engine.js";
import { assertRealPathWithinRoot, checkParents, validateRepoPath } from "./path-sandbox.js";
import { OperationsPolicy } from "./operations-policy.js";

function isNonRepositoryError(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "GIT_ERROR"
    && error.diagnostics.exit_code === 128
    && error.diagnostics.stdout_bytes === 0 && !error.diagnostics.stderr_truncated
    && (error.message === "fatal: not a git repository (or any of the parent directories): .git"
      || /^fatal: not a git repository \(or any parent up to mount point [^\r\n]+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/.test(error.message));
}

// A registered directory can be a subdirectory of a worktree. Git discovery
// skips a damaged .git directory and may even find an unrelated outer index.
async function nearestGitRoot(root: string): Promise<string | undefined> {
  let directory = root;
  for (;;) {
    const marker = join(directory, ".git");
    try {
      const stat = await lstat(marker);
      if (directory === root || !stat.isDirectory()) return directory;
      // Empty ancestor placeholders have no worktree metadata or index.
      const entries = await opendir(marker);
      try {
        if (await entries.read()) return directory;
      } finally {
        await entries.close();
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

type CleanupInput = {
  paths: string[];
  dry_run?: boolean;
};

type CleanupTarget = {
  path: string;
  absolutePath: string;
  type: "file" | "directory";
};

export class CleanupService {
  private readonly ignoreEngine = new IgnoreEngine();

  constructor(private readonly root: string, private readonly policy: OperationsPolicy) {}

  async cleanup(input: CleanupInput) {
    this.policy.assertCleanupAllowed(input.paths);
    const matcher = ignore().add(this.policy.config.cleanup_allowed_globs);
    const targets = await Promise.all(input.paths.map((path) => this.resolveTarget(path, matcher)));
    const existingTargets = targets.filter((target): target is CleanupTarget => target !== undefined);

    if (!input.dry_run) {
      for (const target of existingTargets) {
        await rm(target.absolutePath, { recursive: target.type === "directory" });
      }
    }

    return {
      ok: true as const,
      dry_run: input.dry_run ?? false,
      deleted: existingTargets.map((target) => ({ path: target.path, type: target.type })),
      skipped: targets.flatMap((target, index) => target ? [] : [{ path: input.paths[index] ?? "", reason: "NOT_FOUND" }]),
      warnings: []
    };
  }

  private async resolveTarget(path: string, matcher: ReturnType<typeof ignore>): Promise<CleanupTarget | undefined> {
    const repoPath = this.validateCleanupPath(path, matcher);
    const absolutePath = join(this.root, repoPath);
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(absolutePath);
    } catch (error) {
      if (isNotFoundError(error)) {
        return undefined;
      }
      throw error;
    }

    if (stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO() || stat.isSocket()) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Unsupported cleanup target: ${repoPath}`);
    }
    // Git checks the lexical path, but rm follows parent directory aliases.
    await checkParents(this.root, repoPath, "existing");
    await assertRealPathWithinRoot(this.root, absolutePath);
    await this.assertUntracked(repoPath);

    if (stat.isDirectory()) {
      await this.assertDirectorySafe(repoPath, absolutePath);
      return { path: repoPath, absolutePath, type: "directory" };
    }
    return { path: repoPath, absolutePath, type: "file" };
  }

  private validateCleanupPath(path: string, matcher: ReturnType<typeof ignore>): string {
    const repoPath = validateRepoPath(path);
    if (
      repoPath === "."
      || repoPath === "*"
      || /[*?[\]{}]/.test(repoPath)
      || /[\0\r\n;&|`$<>]/.test(repoPath)
      || repoPath.startsWith(":")
      || repoPath.startsWith("-")
    ) {
      throw new RepoReaderError("CLEANUP_UNSAFE_PATH", `Unsafe cleanup path rejected: ${path}`);
    }
    if (repoPath.toLowerCase().split("/").includes(".git")) {
      throw new RepoReaderError("CLEANUP_UNSAFE_PATH", `Git internals cannot be cleaned up: ${path}`);
    }
    this.assertNotSensitive(repoPath);
    if (!matcher.ignores(repoPath) && !matcher.ignores(`${repoPath}/placeholder`)) {
      throw new RepoReaderError("CLEANUP_NOT_ALLOWED_GLOB", `Path is outside cleanup_allowed_globs: ${repoPath}`);
    }
    return repoPath;
  }

  private assertNotSensitive(repoPath: string): void {
    if (this.ignoreEngine.isSensitiveCandidate(repoPath)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret candidate blocked: ${repoPath}`);
    }
  }

  private async assertDirectorySafe(repoPath: string, absolutePath: string): Promise<void> {
    const entries = await readdir(absolutePath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.toLowerCase() === ".git") {
        throw new RepoReaderError("CLEANUP_UNSAFE_PATH", `Cleanup would remove a nested repository: ${repoPath}`);
      }
      const childRepoPath = `${repoPath}/${entry.name}`;
      this.assertNotSensitive(childRepoPath);
      const childAbsolutePath = join(absolutePath, entry.name);
      const stat = await lstat(childAbsolutePath);
      if (stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO() || stat.isSocket()) {
        throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Unsupported cleanup target: ${childRepoPath}`);
      }
      await assertRealPathWithinRoot(this.root, childAbsolutePath);
      if (stat.isDirectory()) {
        await this.assertDirectorySafe(childRepoPath, childAbsolutePath);
      }
    }
  }

  private async assertUntracked(repoPath: string): Promise<void> {
    const expectedRoot = await nearestGitRoot(this.root);
    let discovery;
    try {
      discovery = await runGitBounded({
        root: this.root,
        args: ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "--revs-only", "HEAD"],
        max_stdout_bytes: 64 * 1024
      });
    } catch (error) {
      if (!expectedRoot && isNonRepositoryError(error)) return;
      throw error;
    }
    const [root, index, head, extra] = discovery.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    if (discovery.stderr || !root || resolve(root) !== expectedRoot || !index || extra !== undefined) {
      throw new RepoReaderError("GIT_ERROR", "Could not verify the Git worktree for cleanup.");
    }
    // ls-files silently treats a missing index as empty. This is normal
    // before the first commit, but not in an established checkout.
    const indexStat = await lstat(index).catch((error) => {
      if (!isNotFoundError(error)) throw error;
    });
    if (indexStat ? !indexStat.isFile() : head !== undefined) {
      throw new RepoReaderError("GIT_ERROR", "Missing or invalid Git index for cleanup.");
    }
    const result = await runGitBounded({
      root: this.root,
      args: ["ls-files", "-z", "--", repoPath],
      max_stdout_bytes: 128 * 1024
    });
    if (result.stderr) {
      throw new RepoReaderError("GIT_ERROR", "Could not verify Git tracking for cleanup.");
    }
    if (result.stdout) {
      throw new RepoReaderError("CLEANUP_TRACKED_PATH", `Cleanup target is tracked by git: ${repoPath}`, {
        diagnostics: { actual_paths: result.stdout.split("\0").filter(Boolean) }
      });
    }
  }
}
