import ignore from "ignore";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { assertDisjointDeletionPaths, assertUntrackedForDeletion } from "./git-operation-safety.js";
import { IgnoreEngine } from "./ignore-engine.js";
import { assertRealPathWithinRoot, validateRepoPath } from "./path-sandbox.js";
import { OperationsPolicy } from "./operations-policy.js";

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
    assertDisjointDeletionPaths(input.paths, "CLEANUP_UNSAFE_PATH");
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
    await assertRealPathWithinRoot(this.root, absolutePath);
    await assertUntrackedForDeletion(this.root, repoPath, "cleanup");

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
    // Reject the checkout itself before visiting any of its children.
    if (entries.some(entry => entry.name.toLowerCase() === ".git")) {
      throw new RepoReaderError("CLEANUP_UNSAFE_PATH", `Cleanup would remove a nested repository: ${repoPath}`);
    }
    for (const entry of entries) {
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
}
