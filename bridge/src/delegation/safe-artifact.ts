import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, open, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readFilePrefix } from "../services/bounded-read.js";
import { isPathWithinRoot } from "../services/path-sandbox.js";
import { AGENT_RUNNER_RUNS_DIR } from "../policies/delegation-control-artifacts.js";
import { RepoReaderError } from "../runtime/errors.js";
import { atomicWriteJson, isAlreadyExistsOrLoop, isFileReadError, isNotFoundError } from "../runtime/fs-helpers.js";

// Check both fixed components without following links. Redirecting even to
// another directory in this repo would expose private replies under an alias.
export async function resolveRunsDirectory(root: string): Promise<string | undefined> {
  const path = join(root, AGENT_RUNNER_RUNS_DIR);
  try {
    if ((await lstat(dirname(path))).isDirectory() && (await lstat(path)).isDirectory()) return path;
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    if (!isFileReadError(error)) throw error;
  }
  throw artifactError(AGENT_RUNNER_RUNS_DIR);
}

export async function readRunEntries(root: string) {
  const path = await resolveRunsDirectory(root);
  if (!path) return [];
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundError(error)) return [];
    throw error;
  }
}

// Shared boundary for repository-owned delegation artifacts.
export async function readSafeRunArtifact(root: string, path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const target = await existingRunEntry(root, path, "file");
    // Bound the actual read, not an earlier file size that can change before open.
    const { buffer, truncated } = await readFilePrefix(target, maxBytes);
    if (truncated) throw artifactError(path);
    return buffer.toString("utf8");
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
}

async function existingRunEntry(root: string, path: string, kind: "file" | "directory"): Promise<string> {
  const absolute = join(root, path);
  // Check the entry itself first: a dangling symlink is unsafe, not absent.
  const stat = await lstat(absolute);
  if (!(kind === "file" ? stat.isFile() : stat.isDirectory())) throw artifactError(path);
  const [rootReal, targetReal] = await Promise.all([realpath(root), realpath(absolute)]);
  // Only the repository root may have an alias. A redirected parent could
  // put private artifacts under a path that the public tools can read.
  if (!isPathWithinRoot(rootReal, targetReal) || targetReal !== join(rootReal, path)) throw artifactError(path);
  return targetReal;
}

export async function assertSafeRunDirectory(root: string, path: string): Promise<void> {
  await existingRunEntry(root, path, "directory");
}

export async function assertSafeRunWrite(root: string, path: string): Promise<void> {
  await assertSafeRunDirectory(root, path.split("/").slice(0, -1).join("/"));
  try {
    await existingRunEntry(root, path, "file");
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
}

/**
 * Exclusively publish complete JSON in an already checked run directory.
 * Linking, rather than renaming, never overwrites another writer's artifact.
 */
export async function createExclusiveRunJson(root: string, path: string, value: unknown): Promise<boolean> {
  const target = join(root, path);
  const temp = `${target}.tmp-${randomUUID()}`;
  const handle = await open(
    temp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600
  );
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    await link(temp, target);
    return true;
  } catch (error) {
    if (isAlreadyExistsOrLoop(error)) return false;
    throw error;
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

export async function writeSafeRunJson(root: string, path: string, value: unknown): Promise<void> {
  await assertSafeRunWrite(root, path);
  await atomicWriteJson(join(root, path), value);
}

function artifactError(path: string): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner artifact is missing, oversized, or unsafe.", {
    diagnostics: { path }
  });
}
