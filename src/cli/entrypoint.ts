import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Returns whether a module URL identifies the process entrypoint.
 *
 * Node can expose different filesystem aliases for the same executable when
 * a package is linked through a symlink, junction, or npm link. Canonicalize
 * both references before comparing them so those aliases still execute the
 * CLI, while retaining the direct path comparison when canonicalization is
 * unavailable.
 */
export function isDirectCliEntry(moduleUrl: string, entryPath?: string): boolean {
  if (!entryPath) {
    return false;
  }

  let modulePath: string;
  try {
    modulePath = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }

  const resolvedModulePath = resolve(modulePath);
  const resolvedEntryPath = resolve(entryPath);
  const canonicalModulePath = canonicalizePath(resolvedModulePath);
  const canonicalEntryPath = canonicalizePath(resolvedEntryPath);

  if (canonicalModulePath && canonicalEntryPath) {
    return pathsEqual(canonicalModulePath, canonicalEntryPath);
  }

  return pathsEqual(resolvedModulePath, resolvedEntryPath);
}

function canonicalizePath(path: string): string | undefined {
  try {
    const nativeRealpath = realpathSync.native;
    if (typeof nativeRealpath === "function") {
      return nativeRealpath(path);
    }
  } catch {
    // Fall back to the portable implementation below.
  }

  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function pathsEqual(left: string, right: string): boolean {
  if (process.platform === "win32") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}
