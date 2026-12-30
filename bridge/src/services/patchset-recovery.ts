import { lstat, readFile, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { join, sep } from "node:path";
import type { OperationLedgerEntry } from "../contracts/operation-receipt.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { atomicWriteFile, hasFsErrorCode, isNotFoundError } from "../runtime/fs-helpers.js";
import { sha256 } from "../runtime/sha256.js";
import { OperationLedgerService } from "./operation-ledger-service.js";
import type { PatchsetApplyFileResult } from "./patchset-apply-results.js";
import { checkParents, type CreatedParent, type PathSandbox } from "./path-sandbox.js";

export async function patchsetLedgerState(root: string, repoId: string, patchsetId: string): Promise<{
  applyEntry?: OperationLedgerEntry;
  rollbackEntry?: OperationLedgerEntry;
  warnings: string[];
}> {
  const ledger = await new OperationLedgerService(root).readAllForRepo(repoId);
  let applyEntry: OperationLedgerEntry | undefined;
  let rollbackEntry: OperationLedgerEntry | undefined;
  for (const event of ledger.events) {
    if (event.patchset_id !== patchsetId) continue;
    if (event.event_type === "write_applied") {
      applyEntry = event;
      rollbackEntry = undefined;
    }
    if (event.event_type === "patchset_rolled_back") rollbackEntry = event;
  }
  return { applyEntry, rollbackEntry, warnings: ledger.warnings };
}

export function assertNoStagedPatchsetPaths(
  statusFiles: Array<{ path: string; index: string }>,
  affectedPaths: string[]
): void {
  const affected = new Set(affectedPaths);
  const staged = statusFiles
    .filter((file) => affected.has(file.path) && file.index.trim().length > 0 && file.index !== "?")
    .map((file) => file.path);
  if (staged.length > 0) {
    throw new RepoReaderError("PATCHSET_ROLLBACK_STAGED_PATHS", "Patchset rollback refuses staged patchset paths.", {
      diagnostics: { actual_paths: staged }
    });
  }
}

export async function readExistingFile(root: string, path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(join(root, path));
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
}

export async function assertDeletableCreatedFile(sandbox: PathSandbox, path: string): Promise<void> {
  const resolved = await sandbox.resolve(path);
  if (!resolved.stat.isFile()) {
    throw new RepoReaderError("PATCHSET_ROLLBACK_UNSUPPORTED_TARGET", "Patchset-created rollback can delete regular files only.", {
      diagnostics: { failed_path: path }
    });
  }
}

type PathSnapshot = { content: Buffer; mode: number };

export async function captureSnapshots(root: string, paths: string[]) {
  const snapshots = new Map<string, PathSnapshot>();
  for (const path of paths) {
    const content = await readExistingFile(root, path);
    if (content) snapshots.set(path, { content, mode: (await lstat(join(root, path))).mode });
  }
  return snapshots;
}

async function ownsParent({ path, dev, ino }: CreatedParent): Promise<boolean> {
  try {
    const current = await lstat(path, { bigint: true });
    return current.dev === dev && current.ino === ino && current.isDirectory() && await realpath(path) === path;
  } catch (error) {
    if (hasFsErrorCode(error, "ENOENT", "ENOTDIR")) return false;
    throw error;
  }
}

async function matchesAppliedState(root: string, path: string, expected: string | undefined, parents: CreatedParent[]): Promise<boolean> {
  // A moved or redirected parent disowns this result, not the rest of the batch.
  let absolute: string;
  try {
    absolute = join(await checkParents(root, path, "existing"), path);
  } catch (error) {
    if (error instanceof RepoReaderError && ["WRITE_PARENT_MISSING", "UNSUPPORTED_FILE_TYPE", "SYMLINK_ESCAPE_REJECTED"].includes(error.code)) {
      return false;
    }
    throw error;
  }
  // Matching bytes under a replacement directory do not belong to this apply.
  for (const parent of parents) {
    if (absolute.startsWith(parent.path + sep) && !await ownsParent(parent)) return false;
  }
  const stat = await lstat(absolute).catch((error: unknown) => {
    if (!isNotFoundError(error)) throw error;
  });
  if (!stat) return expected === undefined;
  return expected !== undefined && stat.isFile() && sha256(await readFile(absolute)) === expected;
}

export async function restoreSnapshots(
  root: string, snapshots: Map<string, PathSnapshot>, results: PatchsetApplyFileResult[], createdParents: CreatedParent[]
): Promise<void> {
  const drift: string[] = [];
  for (const result of results.reverse()) {
    if (!result.changed) continue;
    // Never overwrite later changes. A rename must still own both ends.
    const target = result.new_path ?? result.path;
    if (!await matchesAppliedState(root, target, result.new_sha256, createdParents)
      || (result.new_path && !await matchesAppliedState(root, result.path, undefined, createdParents))) {
      drift.push(target);
      continue;
    }
    const original = join(root, result.path);
    const snapshot = snapshots.get(result.path);
    if (result.new_path) await rename(join(root, result.new_path), original);
    else if (snapshot) await atomicWriteFile(original, snapshot.content, snapshot.mode);
    else await unlink(original);
  }
  for (const parent of createdParents.reverse()) {
    if (!await ownsParent(parent)) continue;
    try {
      await rmdir(parent.path);
    } catch (error) {
      if (!hasFsErrorCode(error, "ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR")) throw error;
    }
  }
  if (drift.length) {
    throw new RepoReaderError("PATCHSET_ROLLBACK_DRIFT", "Failed apply recovery preserved paths changed by another writer.", {
      diagnostics: { actual_paths: drift }
    });
  }
}
