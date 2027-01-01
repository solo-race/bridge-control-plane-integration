import { lstat, opendir, realpath } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { runGitBounded } from "./git-exec.js";
import { normalizeRepoPath } from "./ignore-engine.js";
import { checkParents, createParentPathCheck } from "./path-sandbox.js";

// Default macOS and Windows volumes can resolve different spellings to one
// target. Err on the side of refusing ambiguous deletions on either host.
export const caseInsensitiveDeletion = process.platform === "win32" || process.platform === "darwin";

export function gitOperationEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {})
  };
}

export async function assertExistingParentWithinRoot(root: string, repoPath: string): Promise<void> {
  // Missing files can be restored. Even the nearest existing parent must
  // belong to this checkout, not a nested worktree or an alias to one.
  await checkParents(root, repoPath, "allow_missing");
}

// Share exactly one validation pass, preserving filesystem case.
export function createWorktreePathCheck(root: string, deleted?: ReadonlySet<string>) {
  const check = createParentPathCheck(root, deleted ? { deleted } : "allow_missing");
  return (path: string) => check(posix.dirname(path));
}

// Git can read or create files even after a directory becomes a separate checkout.
export async function assertWorktreePaths(root: string, paths: readonly string[], deleted?: ReadonlySet<string>) {
  const check = createWorktreePathCheck(root, deleted);
  let canonicalRoot = root;
  for (const path of paths) canonicalRoot = await check(path);
  return canonicalRoot;
}

export function samePathSet(actual: string[], expected: string[]): boolean {
  return JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort());
}

export function assertDisjointDeletionPaths(
  paths: string[],
  code: "CLEANUP_UNSAFE_PATH" | "GIT_OPERATION_UNSAFE_PATHSPEC",
  unstagePaths: string[] = []
): void {
  // A trailing separator makes directory prefixes match whole components only.
  const pathKey = (path: string) => {
    const key = posix.normalize(normalizeRepoPath(path) + "/");
    return caseInsensitiveDeletion ? key.toLowerCase().normalize() : key;
  };
  // Unstaging can re-track a path that passed the deletion preview.
  const occupied = unstagePaths.map(pathKey);
  for (const path of paths) {
    const key = pathKey(path);
    if (occupied.some(other => key.startsWith(other) || other.startsWith(key))) {
      throw new RepoReaderError(code, "Deletion targets must not overlap each other or paths to unstage.", {
        diagnostics: { failed_path: path }
      });
    }
    occupied.push(key);
  }
}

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

export async function assertUntrackedForDeletion(approvedRoot: string, repoPath: string, action: "cleanup" | "discard"): Promise<void> {
  // Git checks lexical paths; rm follows parent directory aliases.
  const directory = await checkParents(approvedRoot, repoPath, "existing");
  let target = repoPath;
  if (process.platform === "win32") {
    // ls-files remains case-sensitive even with core.ignorecase=true. Use
    // the long name on disk, rejecting short names and other aliases.
    const absolute = join(directory, repoPath);
    const actual = await realpath(absolute);
    if (relative(absolute, actual) !== "") {
      throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "Use the canonical path for deletion.");
    }
    target = normalizeRepoPath(relative(directory, actual));
  }
  const expectedRoot = await nearestGitRoot(directory);
  const env = gitOperationEnv();
  let discovery;
  try {
    discovery = await runGitBounded({
      root: directory,
      env,
      args: ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "--revs-only", "HEAD"],
      max_stdout_bytes: 64 * 1024
    });
  } catch (error) {
    if (action === "cleanup" && !expectedRoot && isNonRepositoryError(error)) return;
    throw error;
  }
  const [root, index, head, extra] = discovery.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  if (discovery.stderr || !root || resolve(root) !== expectedRoot || !index || extra !== undefined) {
    throw new RepoReaderError("GIT_ERROR", `Could not verify the Git worktree before ${action}.`);
  }
  // ls-files silently treats a missing index as empty. This is normal
  // before the first commit, but not in an established checkout.
  const indexStat = await lstat(index).catch((error) => {
    if (!isNotFoundError(error)) throw error;
  });
  if (indexStat ? !indexStat.isFile() : head !== undefined) {
    throw new RepoReaderError("GIT_ERROR", `Missing or invalid Git index before ${action}.`);
  }
  const result = await runGitBounded({
    root: directory,
    env,
    args: ["ls-files", "-z", "--", caseInsensitiveDeletion ? ":(icase,literal)" + target : target],
    max_stdout_bytes: 128 * 1024
  });
  if (result.stderr) {
    throw new RepoReaderError("GIT_ERROR", `Could not verify Git tracking before ${action}.`);
  }
  if (result.stdout) {
    if (action === "discard") {
      throw new RepoReaderError("DISCARD_TRACKED_PATH_REJECTED", `Discard refuses tracked files: ${repoPath}`);
    }
    throw new RepoReaderError("CLEANUP_TRACKED_PATH", `Cleanup target is tracked by git: ${repoPath}`, {
      diagnostics: { actual_paths: result.stdout.split("\0").filter(Boolean) }
    });
  }
}
