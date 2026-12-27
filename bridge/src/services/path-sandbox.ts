import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { RepoReaderError } from "../runtime/errors.js";
import { hasFsErrorCode } from "../runtime/fs-helpers.js";
import { normalizeRepoPath } from "./ignore-engine.js";

export type BoundaryClassification =
  | { kind: "normal"; path: string }
  | { kind: "nested_repo"; path: string }
  | { kind: "submodule"; path: string };

export class PathSandbox {
  constructor(private readonly root: string) {}

  async resolve(repoPath: string): Promise<{ repoPath: string; realRepoPath: string; absolutePath: string; stat: Stats }> {
    const normalized = validateRepoPath(repoPath);
    if (isDelegationControlArtifact(normalized)) {
      throw internalArtifactBlocked();
    }
    const absolutePath = join(this.root, normalized);
    const [rootReal, targetReal, stat] = await Promise.all([
      realpath(this.root),
      realpath(absolutePath),
      lstat(absolutePath)
    ]);

    if (!isPathWithinRoot(rootReal, targetReal)) {
      throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", `Path escapes approved repository: ${normalized}`);
    }
    const realRepoPath = normalizeRepoPath(relative(rootReal, targetReal));
    if (isDelegationControlArtifact(realRepoPath)) {
      throw internalArtifactBlocked();
    }
    if (stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO() || stat.isSocket()) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${normalized}`);
    }

    return { repoPath: normalized, realRepoPath, absolutePath: targetReal, stat };
  }

  async classifyBoundary(repoPath: string): Promise<BoundaryClassification> {
    const normalized = validateRepoPath(repoPath);
    const absolutePath = join(this.root, normalized);

    try {
      const dotGit = await lstat(join(absolutePath, ".git"));
      if (dotGit.isDirectory()) {
        return { kind: "nested_repo", path: normalized };
      }
      if (dotGit.isFile()) {
        return { kind: "submodule", path: normalized };
      }
    } catch (error) {
      if (!hasFsErrorCode(error, "ENOENT", "ENOTDIR")) throw error;
    }

    return { kind: "normal", path: normalized };
  }
}

function internalArtifactBlocked(): RepoReaderError {
  return new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Internal delegation control artifact blocked.");
}

export function validateRepoPath(repoPath: string): string {
  if (repoPath.length === 0) {
    return ".";
  }
  if (repoPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(repoPath)) {
    throw new RepoReaderError("ABSOLUTE_PATH_REJECTED", `Absolute paths are not allowed: ${repoPath}`);
  }

  const normalized = posix.normalize(normalizeRepoPath(repoPath));
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new RepoReaderError("PATH_TRAVERSAL_REJECTED", `Path traversal is not allowed: ${repoPath}`);
  }
  return normalized === "." ? "." : normalized.replace(/^\.\//, "");
}

export function isNormalizedRepoPath(path: string): boolean {
  try {
    return validateRepoPath(path) === path;
  } catch (error) {
    if (error instanceof RepoReaderError) return false;
    throw error;
  }
}

export function isPathWithinRoot(rootPath: string, targetPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
