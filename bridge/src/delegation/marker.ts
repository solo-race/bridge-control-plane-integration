import { randomUUID } from "node:crypto";
import { link, lstat, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isNotFoundError } from "../runtime/fs-helpers.js";

/** Only stale, unchanged holders may be removed; retry budgets belong to each writer. */
export async function recoverStaleMarker<T>(
  root: string,
  path: string,
  read: (path: string) => Promise<T | undefined>,
  isStale: (marker: T) => boolean
): Promise<"missing" | "active" | "changed" | "recovered"> {
  const observed = await read(path);
  if (observed === undefined) return "missing";
  if (!isStale(observed)) return "active";
  return await removeClaimedMarker(root, path, observed, read, isStale) ? "recovered" : "changed";
}

/**
 * Claim a marker by rename before removing it. Recovery has already observed a
 * stale record; release first checks ownership so it won't move a foreign one.
 * In both cases verify the exact record we actually claimed, not a later holder.
 */
export async function removeClaimedMarker<T>(
  root: string,
  path: string,
  expected: T,
  read: (path: string) => Promise<T | undefined>,
  isStale?: (marker: T) => boolean
): Promise<boolean> {
  if (!isStale && !isDeepStrictEqual(await read(path), expected)) return false;

  const quarantinePath = `${path}.tmp-${randomUUID()}`;
  const original = join(root, path);
  const quarantine = join(root, quarantinePath);
  try {
    await rename(original, quarantine);
  } catch (error) {
    if (isNotFoundError(error)) return true;
    throw error;
  }

  let removed = false;
  try {
    const marker = await read(quarantinePath);
    if (marker === undefined || !isDeepStrictEqual(marker, expected)) return false;
    // A contender may already have installed a new marker while we recovered.
    if (isStale && (!isStale(marker) || await read(path) !== undefined)) return false;
    await rm(quarantine);
    removed = true;
    return true;
  } finally {
    if (!removed) await restoreMarker(original, quarantine);
  }
}

/** A hard link restores the exact bytes only if nobody has reclaimed the path. */
async function restoreMarker(original: string, quarantine: string): Promise<void> {
  try {
    if (!(await lstat(quarantine)).isFile()) return;
    await link(quarantine, original);
    await rm(quarantine);
  } catch {
    // On contention or I/O failure leave the quarantine intact as evidence.
  }
}
