import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { hasFsErrorCode, isFileWriteError, isNotFoundError } from "../runtime/fs-helpers.js";
import { isPathWithinRoot } from "./path-sandbox.js";
import type { RootRegistry } from "./root-registry.js";

export class ReceiptError extends Error {
  constructor(readonly issue: "PATH_REJECTED" | "INVALID" | "UNAVAILABLE") {
    super(issue);
  }
}

export function receiptIssue(error: unknown) {
  if (error instanceof ReceiptError) return error.issue;
  if (hasFsErrorCode(error, "ELOOP")) return "PATH_REJECTED";
  if (isFileWriteError(error) || hasFsErrorCode(error, "EEXIST", "EBUSY", "EMFILE", "ENFILE")) return "UNAVAILABLE";
  return "INTERNAL_ERROR";
}

export async function receiptDirectory(registry: RootRegistry, kind: "delivery" | "git", create = false) {
  const selected = resolve(homedir(), ".local", "state", "codex-workspace", kind);
  const roots = registry.list();
  function assertPrivate(path: string) {
    if (roots.some(repo => isPathWithinRoot(repo.root, path))) throw new ReceiptError("PATH_REJECTED");
  }
  assertPrivate(selected);
  // Resolve the shared parent once, including an alias above a missing directory.
  for (let ancestor = selected; ; ancestor = dirname(ancestor)) {
    let canonical: string;
    try {
      canonical = await realpath(ancestor);
    } catch (error) {
      if (!isNotFoundError(error) || ancestor === dirname(ancestor)) throw error;
      continue;
    }
    const projected = join(canonical, relative(ancestor, selected));
    assertPrivate(projected);
    // A realpath can resolve to a regular file. Windows can return ENOENT
    // below it, which would otherwise look like a missing optional receipt.
    await assertDirectory(canonical);
    if (ancestor === selected) return projected;
    if (!create) return undefined;
    // Create using the checked canonical ancestor, not an alias that may have moved.
    await mkdir(projected, { recursive: true, mode: 0o700 });
    const directory = await realpath(projected);
    assertPrivate(directory);
    await assertDirectory(directory);
    return directory;
  }
}

async function assertDirectory(path: string) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) throw new ReceiptError("PATH_REJECTED");
  if (!stat.isDirectory()) throw new ReceiptError("UNAVAILABLE");
}

// Receipts are generated regular files. Never follow a link or junction in an
// individual slot, even though its parent directory has already been checked.
export async function receiptExists(path: string) {
  const stat = await lstat(path).catch(error => {
    if (!isNotFoundError(error)) throw error;
  });
  if (!stat) return false;
  if (!stat.isFile()) throw new ReceiptError("PATH_REJECTED");
  return true;
}

export function parseReceiptJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ReceiptError("INVALID");
  }
}
