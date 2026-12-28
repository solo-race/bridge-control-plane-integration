import { dirname, join } from "node:path";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { assertRealPathWithinRoot } from "./path-sandbox.js";

export function gitOperationEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {})
  };
}

export async function assertExistingParentWithinRoot(root: string, repoPath: string): Promise<void> {
  let parent = dirname(repoPath);
  while (parent !== ".") {
    const absoluteParent = join(root, parent);
    try {
      await assertRealPathWithinRoot(root, absoluteParent);
      return;
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      parent = dirname(parent);
    }
  }
  await assertRealPathWithinRoot(root, root);
}

export function samePathSet(actual: string[], expected: string[]): boolean {
  return JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort());
}

export function assertNoDuplicateDeletionPaths(
  cleanupPreview: Array<{ path: string }>,
  discardPreview: Array<{ path: string }>
): void {
  const cleanupPaths = new Set(cleanupPreview.map((entry) => entry.path));
  const duplicate = discardPreview.find((entry) => cleanupPaths.has(entry.path));
  if (duplicate) {
    throw new RepoReaderError("GIT_OPERATION_UNSAFE_PATHSPEC", "Recovery path appears in multiple deletion phases.", {
      diagnostics: { failed_path: duplicate.path }
    });
  }
}
