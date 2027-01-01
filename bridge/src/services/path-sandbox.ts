import type { Stats } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { RepoReaderError } from "../runtime/errors.js";
import { directoryId, hasFsErrorCode, isNotFoundError } from "../runtime/fs-helpers.js";
import { normalizeRepoPath } from "./ignore-engine.js";

type BoundaryClassification =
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
    const rootReal = await approvedRootPath(this.root);
    const absolutePath = join(rootReal, normalized);
    const [targetReal, stat] = await Promise.all([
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
    // Git's linked-checkout pointers and private records are not part of
    // this checkout's read grant, even with default excludes overridden.
    if ([normalized, realRepoPath].some(path =>
      /^\.git\/worktrees(?:\/|$)/i.test(path) || (!stat.isDirectory() && /^\.git$/i.test(path))
    )) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", "Use registered worktree IDs, not Git worktree metadata.");
    }
    await assertRepoParents(rootReal, absolutePath, targetReal);
    if (stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO() || stat.isSocket()) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${normalized}`);
    }

    return { repoPath: normalized, realRepoPath, absolutePath: targetReal, stat };
  }

  async classifyBoundary(repoPath: string): Promise<BoundaryClassification> {
    const normalized = validateRepoPath(repoPath);
    const marker = await gitMarker(join(this.root, normalized));
    return { kind: marker ? (marker.isFile() ? "submodule" : "nested_repo") : "normal", path: normalized };
  }
}

async function gitMarker(directory: string) {
  try {
    return await lstat(join(directory, ".git"));
  } catch (error) {
    if (!hasFsErrorCode(error, "ENOENT", "ENOTDIR")) throw error;
  }
}

// A nested checkout may be listed as a boundary, but not entered. Check
// both the resolved ancestry and any intermediate directory aliases: an
// alias can jump into a subdirectory or back out of a nested checkout.
async function assertRepoParents(root: string, absolute: string, target: string) {
  const checked = new Set([root]);
  const check = async (directory: string) => {
    if (!isPathWithinRoot(root, directory)) {
      throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "Path escapes approved repository.");
    }
    let parent = root;
    for (const part of relative(root, directory).split(sep)) {
      if (!part) continue;
      parent = join(parent, part);
      if (checked.has(parent)) continue;
      if (await gitMarker(parent)) {
        throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", "Use a separately registered repository for nested checkouts.");
      }
      checked.add(parent);
    }
  };
  if (target !== root) await check(dirname(target));
  if (absolute !== target) {
    let parent = root;
    for (const part of relative(root, absolute).split(sep).slice(0, -1)) {
      parent = join(parent, part);
      await check(await realpath(parent));
    }
  }
}

function internalArtifactBlocked(): RepoReaderError {
  return new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Internal delegation control artifact blocked.");
}

export function validateRepoPath(repoPath: string): string {
  if (repoPath.length === 0) {
    return ".";
  }
  if (/^(?:[A-Za-z]:)?[\\/]/.test(repoPath)) {
    throw new RepoReaderError("ABSOLUTE_PATH_REJECTED", `Absolute paths are not allowed: ${repoPath}`);
  }

  const normalized = posix.normalize(normalizeRepoPath(repoPath));
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new RepoReaderError("PATH_TRAVERSAL_REJECTED", `Path traversal is not allowed: ${repoPath}`);
  }
  // Win32 may silently open a different file (or an alternate data stream)
  // than the name checked by the repository policy and Git.
  if (process.platform === "win32" && normalized.split("/").some(part => part !== "." && (
    part.includes(":") || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part)
  ))) {
    throw new RepoReaderError("VALIDATION_ERROR", "Use canonical Windows path components.");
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

export type CreatedParent = { path: string; dev: bigint; ino: bigint };

// Windows may expand an 8.3 name anywhere in the approved root. Comparing
// only the final directory would also authorize a redirected ancestor.
async function sameWindowsRoot(path: string, canonical: string): Promise<boolean> {
  if (process.platform !== "win32" || resolve(path) !== path) return false;
  while (path !== canonical) {
    const [left, right] = await Promise.all([lstat(path, { bigint: true }), lstat(canonical, { bigint: true })]);
    const id = directoryId(left);
    if (!id || id !== directoryId(right)) return false;
    const parent = dirname(path);
    const canonicalParent = dirname(canonical);
    if (path === parent || canonical === canonicalParent) return path === parent && canonical === canonicalParent;
    path = parent;
    canonical = canonicalParent;
  }
  return true;
}

async function approvedRootPath(root: string): Promise<string> {
  const canonical = await realpath(root);
  if (canonical !== root && !await sameWindowsRoot(root, canonical)) {
    throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "The approved repository root has moved.");
  }
  return canonical;
}

type ParentCheckMode = "existing" | "allow_missing" | { deleted: ReadonlySet<string> };

// A single read/preflight pass may share ancestor checks, including missing
// and opaque boundaries. Do not keep this checker across a mutation.
export function createParentPathCheck(approvedRoot: string, mode: ParentCheckMode) {
  let canonicalRoot: Promise<string> | undefined;
  const checked = new Map<string, Promise<boolean>>();
  function visit(root: string, directory: string): Promise<boolean> {
    if (directory === ".") return Promise.resolve(true);
    let check = checked.get(directory);
    if (!check) {
      // Defer recursion so a long path need not fit on the JS stack.
      check = Promise.resolve().then(async () =>
        await visit(root, posix.dirname(directory)) && inspectParent(root, directory, mode));
      checked.set(directory, check);
    }
    return check;
  }
  return async (directory: string) => {
    const normalized = validateRepoPath(directory);
    const root = await (canonicalRoot ??= approvedRootPath(approvedRoot));
    await visit(root, normalized);
    return root;
  };
}

// Creation and single-path write-boundary checks always inspect fresh state.
export async function checkParents(
  approvedRoot: string, path: string, mode: ParentCheckMode | "create", createdParents?: CreatedParent[]
) {
  const normalized = validateRepoPath(path);
  const root = await approvedRootPath(approvedRoot);
  let parent = "";
  for (const part of normalized.split("/").slice(0, -1)) {
    parent = parent ? `${parent}/${part}` : part;
    if (!await inspectParent(root, parent, mode, createdParents)) break;
  }
  return root;
}

async function inspectParent(root: string, parent: string, mode: ParentCheckMode | "create", createdParents?: CreatedParent[]) {
  const absolute = join(root, parent);
  const stat = await lstat(absolute).catch((error) => {
    if (!isNotFoundError(error)) throw error;
  });
  if (!stat) {
    if (mode === "allow_missing" || typeof mode === "object") return false;
    if (mode !== "create") {
      throw new RepoReaderError("WRITE_PARENT_MISSING", `Parent directory does not exist: ${parent}`);
    }
    await mkdir(absolute);
    if (createdParents) {
      const { dev, ino } = await lstat(absolute, { bigint: true });
      createdParents.push({ path: absolute, dev, ino });
    }
  }
  if (stat?.isSymbolicLink() || await realpath(absolute) !== absolute) {
    throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "Symbolic link parents are not allowed.", {
      diagnostics: { opaque_parent: parent }
    });
  }
  if (stat && !stat.isDirectory()) {
    // A clean Git merge can delete a regular file and put a new tree in
    // its place. No directory (or alias) exists below that file yet.
    if (stat.isFile() && typeof mode === "object" && mode.deleted.has(parent)) return false;
    throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Not a directory in this repository: ${parent}`);
  }
  if (await gitMarker(absolute)) {
    throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Not a directory in this repository: ${parent}`, {
      diagnostics: { opaque_parent: parent }
    });
  }
  return true;
}

export async function assertRealPathWithinRoot(root: string, target: string): Promise<void> {
  const [rootReal, targetReal] = await Promise.all([approvedRootPath(root), realpath(target)]);
  if (!isPathWithinRoot(rootReal, targetReal)) {
    throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "Path escapes approved repository.");
  }
  await assertRepoParents(rootReal, join(rootReal, relative(root, target)), targetReal);
}

export function isPathWithinRoot(rootPath: string, targetPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
